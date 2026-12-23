import {
  UnfurlError,
  defaultProviders,
  fetchImage,
  isProviderImage,
  parseEmbedUrl,
  type EmbedData,
  type EmbedProvider,
  type FetchPolicy,
  type ImageFetchOptions,
  type PublicImage,
} from "@molat/embeds/server";
import type { Rate } from "./limits.ts";
import { Counts, FairSlots, KeyedBuckets, QueueDisplaced, addressKey } from "./unfurl.ts";

/**
 * GET /image?url=<image>: card and facade images served from the server's own origin, so readers'
 * browsers never contact provider CDNs or the sites link cards point at, and pages need only
 * `img-src 'self'`.
 *
 * An <img> can't send a bearer token, so the route limits what it fetches instead of who asks:
 * images on a provider's declared image hosts (`csp.img`), and images that /unfurl has answered
 * with, for as long as that answer stays cached. Anything else is 404. Every fetch goes through
 * `fetchPublic` with its address checks and a byte cap, and only PNG, JPEG, GIF, WebP and AVIF,
 * checked by their first bytes, with a declared size under the pixel caps, are passed on.
 * Upstream headers are never copied.
 */

export interface ImageLimits {
  /** Per client address (IPv4, or an IPv6 /64). A document full of thumbnails fits in one burst. */
  addressRate: Rate;
  /** Image fetches running at once, in all. */
  maxConcurrent: number;
  /** Image fetches running at once for one address; the rest wait their turn, fairly across addresses. */
  maxRunningPerAddress: number;
  /** Image fetches waiting for a slot, in all. */
  maxQueued: number;
  /** Image fetches running or waiting for one address. */
  maxInProgressPerAddress: number;
  /** Longest a request waits for its image, queue and fetch together. */
  queueTimeoutMs: number;
  /** Largest image fetched, in bytes. */
  maxBytes: number;
  /** Most pixels (width × height) an image may declare. */
  maxPixels: number;
  /** Most bytes the image cache holds. */
  cacheBytes: number;
}

export const defaultImageLimits: ImageLimits = {
  addressRate: { perSecond: 20, burst: 600 },
  maxConcurrent: 16,
  maxRunningPerAddress: 4,
  maxQueued: 512,
  maxInProgressPerAddress: 64,
  queueTimeoutMs: 10_000,
  maxBytes: 5 * 1024 * 1024,
  maxPixels: 40_000_000,
  cacheBytes: 64 * 1024 * 1024,
};

export interface ImageRequest {
  method: string;
  /** Path and query, as in `IncomingMessage.url`. */
  url: string;
  /** The client's address, after trusted proxies. */
  address: string;
}

export interface ImageAnswer {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export type ImageResult = "fetched" | "cached" | "shared" | "unknown" | "invalid" | "rate-limited" | "in-progress" | "busy" | "cancelled" | "failed";

export interface ImageRouteOptions {
  limits?: ImageLimits;
  /** How long an image from an /unfurl answer stays allowed and cached. Default one day. */
  cacheSeconds?: number;
  /** Most image URLs allowed at once; the oldest are forgotten first. Default 50,000. */
  maxAllowed?: number;
  /** Most memory the allowed URLs may take, counted as UTF-16; the oldest are forgotten first. Default 8 MiB. */
  maxAllowedBytes?: number;
  /** Address checks and timeouts for `fetchPublic`. `maxBytes` comes from `limits`. */
  policy?: Omit<FetchPolicy, "maxBytes">;
  providers?: readonly EmbedProvider[];
  /** Replaces `fetchImage` from @molat/embeds/server, for tests. */
  fetchImage?: (url: URL, options: ImageFetchOptions) => Promise<PublicImage>;
  /** Milliseconds. */
  now?: () => number;
}

export interface ImageRoute {
  /** `signal` aborts when the client goes away; its fetch is then dropped unless someone else waits for it. */
  handle(request: ImageRequest, signal?: AbortSignal): Promise<ImageAnswer>;
  /** Allows the images in an /unfurl answer: its thumbnail, image and avatar. */
  allow(data: EmbedData): void;
  readonly results: ReadonlyMap<ImageResult, number>;
}

const errorStatus: Readonly<Record<string, number>> = {
  "invalid-url": 400,
  "blocked-address": 400,
  "blocked-port": 400,
  // A provider-host image that redirects off the provider hosts is not one the proxy serves.
  "blocked-redirect": 404,
  "unsupported-content": 415,
  "too-large": 413,
  timeout: 504,
};

export function createImageRoute(options: ImageRouteOptions = {}): ImageRoute {
  const limits = options.limits ?? defaultImageLimits;
  const now = options.now ?? Date.now;
  const lifetimeMs = (options.cacheSeconds ?? 86_400) * 1000;
  const providers = options.providers ?? defaultProviders;
  const policy: FetchPolicy = { ...options.policy, maxBytes: limits.maxBytes };
  const read = options.fetchImage ?? fetchImage;
  const allowed = new ExpiringKeys(options.maxAllowed ?? 50_000, options.maxAllowedBytes ?? 8 * 1024 * 1024, now);
  const cache = new ImageCache(limits.cacheBytes, now);
  const addresses = new KeyedBuckets(limits.addressRate, 100_000, now);
  const slots = new FairSlots(limits.maxConcurrent, limits.maxRunningPerAddress, limits.maxQueued);
  const addressWork = new Counts();
  /** Fetches under way, by URL; a second caller for the same URL waits for the first. */
  const inFlight = new Map<string, ImageFetch>();
  const results = new Map<ImageResult, number>();

  const count = (result: ImageResult) => results.set(result, (results.get(result) ?? 0) + 1);
  const refuse = (result: ImageResult, status: number, error: string, headers: Record<string, string> = {}): ImageAnswer => {
    count(result);
    return {
      status,
      headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store", ...headers },
      body: new TextEncoder().encode(JSON.stringify({ error })),
    };
  };
  const serve = (result: ImageResult, image: PublicImage): ImageAnswer => {
    count(result);
    return {
      status: 200,
      headers: {
        "content-type": image.contentType,
        "content-length": String(image.bytes.byteLength),
        "cache-control": "public, max-age=86400",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "referrer-policy": "no-referrer",
      },
      body: image.bytes,
    };
  };

  return {
    results,
    allow(data) {
      for (const field of [data.thumbnail, data.image, data.avatar]) {
        const url = field === undefined ? null : parseEmbedUrl(field, policy.ports);
        if (url !== null) allowed.add(url.href, lifetimeMs);
      }
    },
    async handle(request, signal) {
      if (request.method !== "GET") return refuse("invalid", 405, "method-not-allowed", { allow: "GET" });
      const target = parseEmbedUrl(new URL(request.url, "http://localhost").searchParams.get("url") ?? "", policy.ports);
      if (target === null) return refuse("invalid", 400, "invalid-url");
      const key = target.href;
      const isUnfurled = allowed.has(key);
      if (!isUnfurled && !isProviderImage(target, providers)) return refuse("unknown", 404, "unknown-image");
      // Only a signed-in /unfurl chose where an image may redirect; a provider-host image stays on those hosts.
      const followsRedirect = isUnfurled ? undefined : (next: URL) => isProviderImage(next, providers);
      const cached = cache.get(key);
      if (cached !== undefined) return serve("cached", cached);
      const running = inFlight.get(key);
      if (running !== undefined && !running.controller.signal.aborted) return settle("shared", running, signal);

      const address = addressKey(request.address);
      // The cap on work in progress comes before the budget, so a refused request spends nothing.
      if (addressWork.of(address) >= limits.maxInProgressPerAddress) return refuse("in-progress", 429, "too-many-in-progress", { "retry-after": "1" });
      if (!addresses.take(address)) {
        return refuse("rate-limited", 429, "rate-limited", { "retry-after": String(Math.max(1, Math.ceil(1 / limits.addressRate.perSecond))) });
      }
      if (!slots.hasRoom(address)) return refuse("busy", 503, "busy", { "retry-after": "1" });

      const controller = new AbortController();
      const waitLimit = AbortSignal.any([controller.signal, AbortSignal.timeout(limits.queueTimeoutMs)]);
      addressWork.add(address);
      const entry: ImageFetch = {
        controller,
        waiters: 0,
        promise: slots.run(
          address,
          async () => {
            const image = await read(target, { ...policy, maxPixels: limits.maxPixels, signal: waitLimit, ...(followsRedirect === undefined ? {} : { followsRedirect }) });
            cache.set(key, image, lifetimeMs);
            return image;
          },
          waitLimit,
          () => entry.waiters,
        ),
      };
      inFlight.set(key, entry);
      void entry.promise.catch(() => {}).finally(() => {
        addressWork.remove(address);
        if (inFlight.get(key) === entry) inFlight.delete(key);
      });
      return settle("fetched", entry, signal);
    },
  };

  /** Waits for `entry` on behalf of one caller. When every caller has gone, the fetch is dropped or aborted. */
  async function settle(result: ImageResult, entry: ImageFetch, signal: AbortSignal | undefined): Promise<ImageAnswer> {
    entry.waiters += 1;
    const leave = () => {
      entry.waiters -= 1;
      if (entry.waiters === 0) entry.controller.abort();
    };
    if (signal?.aborted) leave();
    else signal?.addEventListener("abort", leave, { once: true });
    try {
      return serve(result, await entry.promise);
    } catch (error) {
      if (signal?.aborted) return refuse("cancelled", 499, "cancelled");
      // Past the queue deadline, or displaced from a full queue by an address with a shorter line.
      if (isTimeout(error) || error instanceof QueueDisplaced) return refuse("busy", 503, "busy", { "retry-after": "1" });
      const code = error instanceof UnfurlError ? error.code : "network";
      return refuse("failed", errorStatus[code] ?? 502, code);
    } finally {
      signal?.removeEventListener("abort", leave);
    }
  }
}

function isTimeout(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError";
}

/** An image fetch under way, the callers waiting for it, and how to stop it once none are. */
interface ImageFetch {
  readonly controller: AbortController;
  readonly promise: Promise<PublicImage>;
  waiters: number;
}

/** Renders the route's counters in the Prometheus text format, for /metrics. */
export function renderImageMetrics(results: ReadonlyMap<ImageResult, number>): string {
  const lines = ["# HELP molat_image_requests_total Image proxy requests, by how they ended.", "# TYPE molat_image_requests_total counter"];
  for (const [result, count] of results) lines.push(`molat_image_requests_total{result="${result}"} ${count}`);
  return lines.join("\n") + "\n";
}

/** Keys that expire, at most `maxKeys` of them taking at most `maxBytes`; past that, the least recently added go first. */
class ExpiringKeys {
  readonly #maxKeys: number;
  readonly #maxBytes: number;
  readonly #now: () => number;
  readonly #expiries = new Map<string, number>();
  #bytes = 0;

  constructor(maxKeys: number, maxBytes: number, now: () => number) {
    this.#maxKeys = maxKeys;
    this.#maxBytes = maxBytes;
    this.#now = now;
  }

  add(key: string, lifetimeMs: number): void {
    this.#remove(key);
    this.#expiries.set(key, this.#now() + lifetimeMs);
    this.#bytes += key.length * 2;
    while (this.#expiries.size > this.#maxKeys || this.#bytes > this.#maxBytes) this.#remove(this.#expiries.keys().next().value!);
  }

  has(key: string): boolean {
    const expires = this.#expiries.get(key);
    if (expires === undefined) return false;
    if (expires > this.#now()) return true;
    this.#remove(key);
    return false;
  }

  #remove(key: string): void {
    if (this.#expiries.delete(key)) this.#bytes -= key.length * 2;
  }
}

/** Images by URL, holding at most `maxBytes` in all; the least recently used go first. */
class ImageCache {
  readonly #maxBytes: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, { image: PublicImage; expires: number }>();
  #bytes = 0;

  constructor(maxBytes: number, now: () => number) {
    this.#maxBytes = maxBytes;
    this.#now = now;
  }

  get(key: string): PublicImage | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    this.#remove(key);
    if (entry.expires <= this.#now()) return undefined;
    this.#entries.set(key, entry);
    this.#bytes += entry.image.bytes.byteLength;
    return entry.image;
  }

  set(key: string, image: PublicImage, lifetimeMs: number): void {
    this.#remove(key);
    if (image.bytes.byteLength > this.#maxBytes) return;
    this.#entries.set(key, { image, expires: this.#now() + lifetimeMs });
    this.#bytes += image.bytes.byteLength;
    for (const oldKey of this.#entries.keys()) {
      if (this.#bytes <= this.#maxBytes) break;
      this.#remove(oldKey);
    }
  }

  #remove(key: string): void {
    const entry = this.#entries.get(key);
    if (entry === undefined) return;
    this.#entries.delete(key);
    this.#bytes -= entry.image.bytes.byteLength;
  }
}
