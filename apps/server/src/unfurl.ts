import { isIP } from "node:net";
import { UnfurlError, memoryCache, parseEmbedUrl, unfurl, type EmbedData, type UnfurlCache, type UnfurlOptions } from "@molat/embeds/server";
import type { Authorization, Authorize } from "./auth.ts";
import { TokenBucket, type Rate } from "./limits.ts";

/**
 * GET /unfurl?doc=<documentId>&url=<page>: the @molat/embeds unfurl behind the server's token model.
 *
 * An open unfurl endpoint is a free fetch proxy, so every request needs a bearer token that
 * authorizes `doc`, at any access level (readers' clients unfurl stored links too). Work that
 * reaches the network costs one token from the actor's budget and one from the caller's address budget.
 * A cached URL, or one already being fetched for someone else, costs nothing.
 *
 * Fetches share the server's slots fairly: each actor has its own line, slots go to the lines in
 * turn, and no actor runs more than a few at once, so one actor's slow URLs can't hold everyone
 * else up. Work in progress is capped per actor and per address, queued work has a deadline, and
 * a fetch nobody is waiting for any more (every caller disconnected) is dropped or aborted.
 */

/** Limits that leave normal use alone: a person pastes a link now and then, and a document opens with dozens. */
export interface UnfurlLimits {
  /** Per actor (the token's `sub`), across all documents. */
  actorRate: Rate;
  /** Per client address: an IPv4 address, or an IPv6 /64, since one host usually holds a whole /64. */
  addressRate: Rate;
  /** Unfurls fetching at once, server-wide. Later ones wait in their actor's line. */
  maxConcurrent: number;
  /** Unfurls one actor may have fetching at once; the rest of its work waits its turn. */
  maxRunningPerActor: number;
  /** Unfurls waiting, server-wide; past this the server answers 503. */
  maxQueued: number;
  /** Unfurls fetching or waiting for one actor; past this, 429. */
  maxInProgressPerActor: number;
  /** Unfurls fetching or waiting for one address; past this, 429. */
  maxInProgressPerAddress: number;
  /** Longest an unfurl waits for a slot before the server answers 503. The fetch itself has its own 5 s. */
  queueTimeoutMs: number;
}

export const defaultUnfurlLimits: UnfurlLimits = {
  /** A burst of 60 opens a document full of new links; 2 a second is far above pasting by hand. */
  actorRate: { perSecond: 2, burst: 60 },
  /** Several people behind one office NAT share this; cached URLs never count. */
  addressRate: { perSecond: 10, burst: 300 },
  maxConcurrent: 16,
  maxRunningPerActor: 4,
  maxQueued: 1024,
  /** Above the actor's burst, so a document full of new links is queued, not refused. */
  maxInProgressPerActor: 64,
  /** Four people behind one NAT opening documents full of new links; measured in test/unfurl-office.test.ts. */
  maxInProgressPerAddress: 256,
  queueTimeoutMs: 10_000,
};

/** The parts of an HTTP request the route reads. `address` is the client's, after trusted proxies. */
export interface UnfurlRequest {
  method: string;
  /** Path and query, as in `IncomingMessage.url`. */
  url: string;
  authorization: string | undefined;
  address: string;
}

export interface UnfurlAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** Each way a request can end, counted for /metrics. */
export type UnfurlResult =
  | "fetched"
  | "cached"
  | "shared"
  | "unauthorized"
  | "invalid"
  | "rate-limited-actor"
  | "rate-limited-address"
  | "in-progress-actor"
  | "in-progress-address"
  | "busy"
  | "cancelled"
  | "failed";

export interface UnfurlRouteOptions {
  authorize: Authorize;
  isDocumentId: (id: string) => boolean;
  limits?: UnfurlLimits;
  /** Results by URL. Default: in memory, 10,000 entries and 32 MiB. */
  cache?: UnfurlCache;
  /** How long a result stays cached. Default one day. */
  cacheSeconds?: number;
  /** Fetch policy and providers for `unfurl`. */
  policy?: Omit<UnfurlOptions, "cache" | "ttlSeconds">;
  /** Most actors and most addresses tracked at once; the least recently seen are forgotten first. */
  maxTrackedKeys?: number;
  /** Called with every result the route answers with, cached or not, e.g. to allow its images in /image. */
  onAnswer?: (data: EmbedData) => void;
  /** Replaces `unfurl` from @molat/embeds/server, for tests. */
  fetchEmbed?: (url: string, options: UnfurlOptions) => Promise<EmbedData>;
  /** Milliseconds, for the token buckets. */
  now?: () => number;
}

export interface UnfurlRoute {
  /** `signal` aborts when the client goes away; its unfurl is then dropped unless someone else waits for it. */
  handle(request: UnfurlRequest, signal?: AbortSignal): Promise<UnfurlAnswer>;
  readonly results: ReadonlyMap<UnfurlResult, number>;
}

const errorStatus: Readonly<Record<string, number>> = { "invalid-url": 400, "blocked-address": 400, "blocked-port": 400, timeout: 504 };

export function createUnfurlRoute(options: UnfurlRouteOptions): UnfurlRoute {
  const limits = options.limits ?? defaultUnfurlLimits;
  const now = options.now ?? (() => performance.now());
  const maxTrackedKeys = options.maxTrackedKeys ?? 100_000;
  const actors = new KeyedBuckets(limits.actorRate, maxTrackedKeys, now);
  const addresses = new KeyedBuckets(limits.addressRate, maxTrackedKeys, now);
  const cache = options.cache ?? memoryCache(10_000);
  const unfurlOptions: UnfurlOptions = { ...options.policy, cache, ttlSeconds: options.cacheSeconds ?? 86_400 };
  const fetchEmbed = options.fetchEmbed ?? unfurl;
  const slots = new FairSlots(limits.maxConcurrent, limits.maxRunningPerActor, limits.maxQueued);
  const actorWork = new Counts();
  const addressWork = new Counts();
  /** Fetches under way, by URL; a second caller for the same URL waits for the first. */
  const inFlight = new Map<string, Fetch>();
  const results = new Map<UnfurlResult, number>();

  const answer = (result: UnfurlResult, status: number, body: unknown, headers: Record<string, string> = {}): UnfurlAnswer => {
    results.set(result, (results.get(result) ?? 0) + 1);
    return {
      status,
      headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store", ...headers },
      body: JSON.stringify(body),
    };
  };
  // The answer depends only on the URL, but the caller had to sign in to get it: keep it out of shared caches.
  const found = (result: UnfurlResult, data: EmbedData) => {
    options.onAnswer?.(data);
    return answer(result, 200, data, { "cache-control": "private, max-age=3600" });
  };
  const limited = (result: UnfurlResult, limit: "actor" | "address", rate: Rate) =>
    answer(result, 429, { error: "rate-limited", limit }, { "retry-after": String(retryAfterSeconds(rate)) });
  const crowded = (result: UnfurlResult, limit: "actor" | "address") => answer(result, 429, { error: "too-many-in-progress", limit }, { "retry-after": "1" });

  /** The queue is full. Everything waiting now has run or been refused once the queue deadline passes. */
  const full = () => answer("busy", 503, { error: "busy" }, { "retry-after": String(Math.min(60, Math.ceil(limits.queueTimeoutMs / 1000))) });

  return {
    results,
    async handle(request, signal) {
      if (request.method !== "GET") return answer("invalid", 405, { error: "method-not-allowed" }, { allow: "GET" });
      const params = new URL(request.url, "http://localhost").searchParams;
      const token = bearerToken(request.authorization);
      if (token === null) return answer("unauthorized", 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
      const documentId = params.get("doc") ?? "";
      if (!options.isDocumentId(documentId)) return answer("invalid", 400, { error: "invalid-document" });
      const authorization = await options.authorize(token, documentId).catch(() => null);
      if (authorization === null || isExpired(authorization)) return answer("unauthorized", 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });

      const target = parseEmbedUrl(params.get("url") ?? "", unfurlOptions.ports);
      if (target === null) return answer("invalid", 400, { error: "invalid-url" });
      const key = target.href;
      const cached = await cache.get(key);
      if (cached !== undefined) return found("cached", cached);
      const running = inFlight.get(key);
      if (running !== undefined && !running.controller.signal.aborted) return settle("shared", running, signal);

      const actor = authorization.actor;
      const address = addressKey(request.address);
      // Caps on work in progress come before the budgets, so a refused request spends nothing.
      if (actorWork.of(actor) >= limits.maxInProgressPerActor) return crowded("in-progress-actor", "actor");
      if (addressWork.of(address) >= limits.maxInProgressPerAddress) return crowded("in-progress-address", "address");
      // The actor pays first: an actor over budget who keeps retrying spends only its own tokens,
      // never the address budget it shares with others behind the same NAT.
      if (!actors.take(actor)) return limited("rate-limited-actor", "actor", limits.actorRate);
      if (!addresses.take(address)) return limited("rate-limited-address", "address", limits.addressRate);
      if (!slots.hasRoom(actor)) return full();

      const controller = new AbortController();
      const waitLimit = AbortSignal.any([controller.signal, AbortSignal.timeout(limits.queueTimeoutMs)]);
      actorWork.add(actor);
      addressWork.add(address);
      const entry: Fetch = {
        controller,
        waiters: 0,
        promise: slots.run(actor, () => fetchEmbed(key, { ...unfurlOptions, signal: controller.signal }), waitLimit, () => entry.waiters),
      };
      inFlight.set(key, entry);
      void entry.promise.catch(() => {}).finally(() => {
        actorWork.remove(actor);
        addressWork.remove(address);
        if (inFlight.get(key) === entry) inFlight.delete(key);
      });
      return settle("fetched", entry, signal);
    },
  };

  /** Waits for `entry` on behalf of one caller. When every caller has gone, the fetch is dropped or aborted. */
  async function settle(result: UnfurlResult, entry: Fetch, signal: AbortSignal | undefined): Promise<UnfurlAnswer> {
    entry.waiters += 1;
    const leave = () => {
      entry.waiters -= 1;
      if (entry.waiters === 0) entry.controller.abort();
    };
    if (signal?.aborted) leave();
    else signal?.addEventListener("abort", leave, { once: true });
    try {
      return found(result, await entry.promise);
    } catch (error) {
      if (signal?.aborted) return answer("cancelled", 499, { error: "cancelled" });
      // Displaced from a full queue by a caller with a shorter line.
      if (error instanceof QueueDisplaced) return full();
      // Past the queue deadline.
      if (error instanceof DOMException && error.name === "TimeoutError") {
        return answer("busy", 503, { error: "busy" }, { "retry-after": "1" });
      }
      const code = error instanceof UnfurlError ? error.code : "network";
      return answer("failed", errorStatus[code] ?? 502, { error: code });
    } finally {
      signal?.removeEventListener("abort", leave);
    }
  }
}

/** A fetch under way, the callers waiting for it, and how to stop it once none are. */
interface Fetch {
  readonly controller: AbortController;
  readonly promise: Promise<EmbedData>;
  waiters: number;
}

/** How many of something each key has; keys at zero are dropped. */
export class Counts {
  readonly #counts = new Map<string, number>();

  of(key: string): number {
    return this.#counts.get(key) ?? 0;
  }

  add(key: string): void {
    this.#counts.set(key, this.of(key) + 1);
  }

  remove(key: string): void {
    const count = this.of(key) - 1;
    if (count <= 0) this.#counts.delete(key);
    else this.#counts.set(key, count);
  }
}

/** Renders the route's counters in the Prometheus text format, for /metrics. */
export function renderUnfurlMetrics(results: ReadonlyMap<UnfurlResult, number>): string {
  const lines = ["# HELP molat_unfurl_requests_total Unfurl requests, by how they ended.", "# TYPE molat_unfurl_requests_total counter"];
  for (const [result, count] of results) lines.push(`molat_unfurl_requests_total{result="${result}"} ${count}`);
  return lines.join("\n") + "\n";
}

/** Seconds until one token is back: an upper bound, since the bucket was short of a whole token. */
function retryAfterSeconds(rate: Rate): number {
  return Math.max(1, Math.ceil(1 / rate.perSecond));
}

/**
 * A token bucket per key, forgetting keys that no longer matter. Keys are kept in order of last
 * use; a key idle long enough to have refilled completely is the same as a new one, so dropping it
 * changes nothing. Past `maxKeys`, the least recently used key is dropped even if not yet full.
 */
export class KeyedBuckets {
  readonly #rate: Rate;
  readonly #maxKeys: number;
  readonly #now: () => number;
  readonly #fullAfterMs: number;
  readonly #buckets = new Map<string, { bucket: TokenBucket; usedAt: number }>();

  constructor(rate: Rate, maxKeys: number, now: () => number) {
    this.#rate = rate;
    this.#maxKeys = maxKeys;
    this.#now = now;
    this.#fullAfterMs = (rate.burst / rate.perSecond) * 1000;
  }

  get size(): number {
    return this.#buckets.size;
  }

  /** Takes one token from `key`'s bucket. False, taking nothing, when it is empty. */
  take(key: string): boolean {
    const at = this.#now();
    for (const [oldKey, entry] of this.#buckets) {
      if (at - entry.usedAt < this.#fullAfterMs) break;
      this.#buckets.delete(oldKey);
    }
    const entry = this.#buckets.get(key) ?? { bucket: new TokenBucket(this.#rate, this.#now), usedAt: at };
    this.#buckets.delete(key);
    entry.usedAt = at;
    this.#buckets.set(key, entry);
    while (this.#buckets.size > this.#maxKeys) this.#buckets.delete(this.#buckets.keys().next().value!);
    return entry.bucket.take(1);
  }
}

/** Why a queued task never ran: a caller from a shorter line needed its place. */
export class QueueDisplaced extends Error {
  constructor() {
    super("A caller with a shorter line took this place in the queue");
    this.name = "QueueDisplaced";
  }
}

/** A task waiting in a line: how to start it, and how to refuse it. */
interface Waiter {
  readonly start: () => void;
  readonly displace: () => void;
  /** How many callers wait for its result now. */
  readonly callers: () => number;
}

/**
 * At most `max` tasks at once and `maxPerKey` per key. Tasks that can't start wait in their key's
 * line, and a freed slot goes to the key with the fewest tasks running, so one key with many
 * tasks can't hold up the others. At most `maxWaiting` tasks wait in all; when they are that many,
 * a key with a shorter line still gets in, and a task of the longest line is refused with
 * `QueueDisplaced`, so a few keys can't fill the queue for everyone. The refused task is the one
 * the fewest callers wait for, and the newest of those.
 */
export class FairSlots {
  readonly #max: number;
  readonly #maxPerKey: number;
  readonly #maxWaiting: number;
  #running = 0;
  readonly #runningByKey = new Counts();
  /** Lines by key, in the order they are served next. */
  readonly #lines = new Map<string, Waiter[]>();
  #waiting = 0;

  constructor(max: number, maxPerKey: number, maxWaiting: number) {
    this.#max = max;
    this.#maxPerKey = maxPerKey;
    this.#maxWaiting = maxWaiting;
  }

  /** Whether a task for `key` would start or wait now, rather than be refused. */
  hasRoom(key: string): boolean {
    return this.#canStart(key) || this.#waiting < this.#maxWaiting || this.#longerLine(key) > 0;
  }

  /**
   * Runs `task` once `key` has a slot. If `signal` aborts first, the task never runs and this rejects
   * with its reason. Check `hasRoom(key)` first: without room, this rejects with `QueueDisplaced`.
   * `callers` says how many callers wait for the result, which can change while the task waits.
   */
  run<T>(key: string, task: () => Promise<T>, signal: AbortSignal, callers: () => number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        this.#running += 1;
        this.#runningByKey.add(key);
        task()
          .then(resolve, reject)
          .finally(() => {
            this.#running -= 1;
            this.#runningByKey.remove(key);
            this.#startWaiting();
          });
      };
      if (this.#canStart(key)) return start();
      if (signal.aborted) return reject(signal.reason);
      if (this.#waiting >= this.#maxWaiting) {
        const refused = this.#leastShared(this.#longerLine(key));
        if (refused === undefined) return reject(new QueueDisplaced());
        refused.displace();
      }
      const waiter: Waiter = {
        start: () => {
          signal.removeEventListener("abort", leave);
          start();
        },
        displace: () => {
          signal.removeEventListener("abort", leave);
          this.#removeWaiter(key, waiter);
          reject(new QueueDisplaced());
        },
        callers,
      };
      const leave = () => {
        if (this.#removeWaiter(key, waiter)) reject(signal.reason);
      };
      signal.addEventListener("abort", leave, { once: true });
      const line = this.#lines.get(key);
      if (line === undefined) this.#lines.set(key, [waiter]);
      else line.push(waiter);
      this.#waiting += 1;
    });
  }

  /** Takes `waiter` out of its line; false if it had already left. */
  #removeWaiter(key: string, waiter: Waiter): boolean {
    const line = this.#lines.get(key);
    const index = line?.indexOf(waiter) ?? -1;
    if (index < 0) return false;
    line!.splice(index, 1);
    if (line!.length === 0) this.#lines.delete(key);
    this.#waiting -= 1;
    return true;
  }

  /** The length of the longest line, or 0 when `key`'s own is as long. */
  #longerLine(key: string): number {
    let longest = 0;
    for (const line of this.#lines.values()) longest = Math.max(longest, line.length);
    return longest > (this.#lines.get(key)?.length ?? 0) ? longest : 0;
  }

  /** Of the tasks in lines this long, the one the fewest callers wait for; within a line, the newest of those. */
  #leastShared(length: number): Waiter | undefined {
    let chosen: Waiter | undefined;
    let fewest = Infinity;
    for (const line of this.#lines.values()) {
      if (line.length !== length) continue;
      for (let index = line.length - 1; index >= 0 && fewest > 1; index--) {
        const callers = line[index]!.callers();
        if (callers >= fewest) continue;
        chosen = line[index];
        fewest = callers;
      }
    }
    return chosen;
  }

  #canStart(key: string): boolean {
    return this.#running < this.#max && this.#runningByKey.of(key) < this.#maxPerKey;
  }

  /**
   * Fills free slots, one task at a time, from the line whose key has the fewest tasks running;
   * ties go to the line that waited longest since it was last served, and a served line moves to the back.
   */
  #startWaiting(): void {
    while (this.#running < this.#max) {
      let chosen: string | undefined;
      for (const key of this.#lines.keys()) {
        if (!this.#canStart(key)) continue;
        if (chosen === undefined || this.#runningByKey.of(key) < this.#runningByKey.of(chosen)) chosen = key;
      }
      if (chosen === undefined) return;
      const line = this.#lines.get(chosen)!;
      const next = line.shift()!;
      this.#lines.delete(chosen);
      if (line.length > 0) this.#lines.set(chosen, line);
      this.#waiting -= 1;
      next.start();
    }
  }
}

/**
 * The client's address. With `trustedProxies` set to the number of proxies in front of the server,
 * it is that many entries from the right of X-Forwarded-For; otherwise, the socket's peer.
 * Entries further left were written by the client and are never trusted.
 */
export function clientAddress(socketAddress: string | undefined, forwardedFor: string | string[] | undefined, trustedProxies: number): string {
  const peer = socketAddress ?? "";
  if (trustedProxies === 0 || forwardedFor === undefined) return peer;
  const hops = (Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor).split(",").map((entry) => entry.trim());
  const entry = hops[hops.length - trustedProxies];
  return entry !== undefined && isIP(entry) !== 0 ? entry : peer;
}

/** The budget an address draws on: IPv4 as is (also when written as ::ffff:a.b.c.d), IPv6 by its /64. */
export function addressKey(address: string): string {
  const plain = address.split("%")[0]!;
  if (isIP(plain) !== 6) return plain;
  const groups = ipv6Groups(plain);
  if (groups === null) return plain;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255].join(".");
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

/** The eight 16-bit groups of a valid IPv6 address. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4 !== null) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::") as [string, string | undefined];
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return null;
  return [...left, ...Array<string>(tail === undefined ? 0 : missing).fill("0"), ...right].map((group) => parseInt(group, 16));
}

function bearerToken(header: string | undefined): string | null {
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return match?.[1] ?? null;
}

function isExpired(authorization: Authorization): boolean {
  return authorization.expiresAt !== undefined && Date.now() >= authorization.expiresAt;
}
