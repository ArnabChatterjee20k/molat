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
 */

/** Limits that leave normal use alone: a person pastes a link now and then, and a document opens with dozens. */
export interface UnfurlLimits {
  /** Per actor (the token's `sub`), across all documents. */
  actorRate: Rate;
  /** Per client address: an IPv4 address, or an IPv6 /64, since one host usually holds a whole /64. */
  addressRate: Rate;
  /** Unfurls fetching at once, server-wide. Later ones wait in line. */
  maxConcurrent: number;
  /** Unfurls waiting for a slot; past this the server answers 503. */
  maxQueued: number;
}

export const defaultUnfurlLimits: UnfurlLimits = {
  /** A burst of 60 opens a document full of new links; 2 a second is far above pasting by hand. */
  actorRate: { perSecond: 2, burst: 60 },
  /** Several people behind one office NAT share this; cached URLs never count. */
  addressRate: { perSecond: 10, burst: 300 },
  maxConcurrent: 16,
  maxQueued: 256,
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
  | "busy"
  | "failed";

export interface UnfurlRouteOptions {
  authorize: Authorize;
  isDocumentId: (id: string) => boolean;
  limits?: UnfurlLimits;
  /** Results by URL. Default: in memory, 10,000 entries. */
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
  handle(request: UnfurlRequest): Promise<UnfurlAnswer>;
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
  const slots = new Slots(limits.maxConcurrent, limits.maxQueued);
  /** Fetches under way, by URL; a second caller for the same URL waits for the first. */
  const inFlight = new Map<string, Promise<EmbedData>>();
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

  return {
    results,
    async handle(request) {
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
      if (running !== undefined) return settle("shared", running);

      // The actor pays first: an actor over budget who keeps retrying spends only its own tokens,
      // never the address budget it shares with others behind the same NAT.
      if (!actors.take(authorization.actor)) return limited("rate-limited-actor", "actor", limits.actorRate);
      if (!addresses.take(addressKey(request.address))) return limited("rate-limited-address", "address", limits.addressRate);
      if (!slots.hasRoom()) return answer("busy", 503, { error: "busy" }, { "retry-after": "1" });

      const fetching = slots.run(() => fetchEmbed(key, unfurlOptions));
      inFlight.set(key, fetching);
      void fetching.catch(() => {}).finally(() => {
        if (inFlight.get(key) === fetching) inFlight.delete(key);
      });
      return settle("fetched", fetching);
    },
  };

  async function settle(result: UnfurlResult, fetching: Promise<EmbedData>): Promise<UnfurlAnswer> {
    try {
      return found(result, await fetching);
    } catch (error) {
      const code = error instanceof UnfurlError ? error.code : "network";
      return answer("failed", errorStatus[code] ?? 502, { error: code });
    }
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

/** At most `max` tasks at once; up to `maxQueued` more wait in order. */
export class Slots {
  readonly #max: number;
  readonly #maxQueued: number;
  #running = 0;
  readonly #waiting: Array<() => void> = [];

  constructor(max: number, maxQueued: number) {
    this.#max = max;
    this.#maxQueued = maxQueued;
  }

  hasRoom(): boolean {
    return this.#running < this.#max || this.#waiting.length < this.#maxQueued;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#running >= this.#max) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    else this.#running += 1;
    try {
      return await task();
    } finally {
      // The slot passes straight to the next in line, so #running stays the same.
      const next = this.#waiting.shift();
      if (next === undefined) this.#running -= 1;
      else next();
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
