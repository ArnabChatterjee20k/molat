import {
  UnfurlError,
  defaultProviders,
  fetchImage,
  isProviderImage,
  parseEmbedUrl,
  type EmbedData,
  type EmbedProvider,
  type FetchPolicy,
  type PublicImage,
} from "@molat/embeds/server";
import type { Rate } from "./limits.ts";
import { KeyedBuckets, Slots, addressKey } from "./unfurl.ts";

/**
 * GET /image?url=<image>: card and facade images served from the server's own origin, so readers'
 * browsers never contact provider CDNs or the sites link cards point at, and pages need only
 * `img-src 'self'`.
 *
 * An <img> can't send a bearer token, so the route limits what it fetches instead of who asks:
 * images on a provider's declared image hosts (`csp.img`), and images that /unfurl has answered
 * with, for as long as that answer stays cached. Anything else is 404. Every fetch goes through
 * `fetchPublic` with its address checks, and only PNG, JPEG, GIF, WebP and AVIF, checked by their
 * first bytes, are passed on. Upstream headers are never copied.
 */

export interface ImageLimits {
  /** Per client address (IPv4, or an IPv6 /64). A document full of thumbnails fits in one burst. */
  addressRate: Rate;
  maxConcurrent: number;
  maxQueued: number;
  /** Largest image fetched. */
  maxBytes: number;
  /** Most bytes the image cache holds. */
  cacheBytes: number;
}

export const defaultImageLimits: ImageLimits = {
  addressRate: { perSecond: 20, burst: 600 },
  maxConcurrent: 16,
  maxQueued: 512,
  maxBytes: 5 * 1024 * 1024,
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

export type ImageResult = "fetched" | "cached" | "shared" | "unknown" | "invalid" | "rate-limited" | "busy" | "failed";

export interface ImageRouteOptions {
  limits?: ImageLimits;
  /** How long an image from an /unfurl answer stays allowed and cached. Default one day. */
  cacheSeconds?: number;
  /** Most image URLs allowed at once; the oldest are forgotten first. */
  maxAllowed?: number;
  /** Address checks and timeouts for `fetchPublic`. `maxBytes` comes from `limits`. */
  policy?: Omit<FetchPolicy, "maxBytes">;
  providers?: readonly EmbedProvider[];
  /** Replaces `fetchImage` from @molat/embeds/server, for tests. */
  fetchImage?: (url: URL, policy: FetchPolicy) => Promise<PublicImage>;
  /** Milliseconds. */
  now?: () => number;
}

export interface ImageRoute {
  handle(request: ImageRequest): Promise<ImageAnswer>;
  /** Allows the images in an /unfurl answer: its thumbnail, image and avatar. */
  allow(data: EmbedData): void;
  readonly results: ReadonlyMap<ImageResult, number>;
}

const errorStatus: Readonly<Record<string, number>> = {
  "invalid-url": 400,
  "blocked-address": 400,
  "blocked-port": 400,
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
  const allowed = new ExpiringKeys(options.maxAllowed ?? 50_000, now);
  const cache = new ImageCache(limits.cacheBytes, now);
  const addresses = new KeyedBuckets(limits.addressRate, 100_000, now);
  const slots = new Slots(limits.maxConcurrent, limits.maxQueued);
  const inFlight = new Map<string, Promise<PublicImage>>();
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
    async handle(request) {
      if (request.method !== "GET") return refuse("invalid", 405, "method-not-allowed", { allow: "GET" });
      const target = parseEmbedUrl(new URL(request.url, "http://localhost").searchParams.get("url") ?? "", policy.ports);
      if (target === null) return refuse("invalid", 400, "invalid-url");
      const key = target.href;
      if (!isProviderImage(target, providers) && !allowed.has(key)) return refuse("unknown", 404, "unknown-image");
      const cached = cache.get(key);
      if (cached !== undefined) return serve("cached", cached);
      const running = inFlight.get(key);
      if (running !== undefined) return settle("shared", running);
      if (!addresses.take(addressKey(request.address))) {
        return refuse("rate-limited", 429, "rate-limited", { "retry-after": String(Math.max(1, Math.ceil(1 / limits.addressRate.perSecond))) });
      }
      if (!slots.hasRoom()) return refuse("busy", 503, "busy", { "retry-after": "1" });
      const fetching = slots.run(async () => {
        const image = await read(target, policy);
        cache.set(key, image, lifetimeMs);
        return image;
      });
      inFlight.set(key, fetching);
      void fetching.catch(() => {}).finally(() => {
        if (inFlight.get(key) === fetching) inFlight.delete(key);
      });
      return settle("fetched", fetching);
    },
  };

  async function settle(result: ImageResult, fetching: Promise<PublicImage>): Promise<ImageAnswer> {
    try {
      return serve(result, await fetching);
    } catch (error) {
      const code = error instanceof UnfurlError ? error.code : "network";
      return refuse("failed", errorStatus[code] ?? 502, code);
    }
  }
}

/** Renders the route's counters in the Prometheus text format, for /metrics. */
export function renderImageMetrics(results: ReadonlyMap<ImageResult, number>): string {
  const lines = ["# HELP molat_image_requests_total Image proxy requests, by how they ended.", "# TYPE molat_image_requests_total counter"];
  for (const [result, count] of results) lines.push(`molat_image_requests_total{result="${result}"} ${count}`);
  return lines.join("\n") + "\n";
}

/** Keys that expire, at most `maxKeys` of them; past that, the least recently added go first. */
class ExpiringKeys {
  readonly #maxKeys: number;
  readonly #now: () => number;
  readonly #expiries = new Map<string, number>();

  constructor(maxKeys: number, now: () => number) {
    this.#maxKeys = maxKeys;
    this.#now = now;
  }

  add(key: string, lifetimeMs: number): void {
    this.#expiries.delete(key);
    this.#expiries.set(key, this.#now() + lifetimeMs);
    while (this.#expiries.size > this.#maxKeys) this.#expiries.delete(this.#expiries.keys().next().value!);
  }

  has(key: string): boolean {
    const expires = this.#expiries.get(key);
    if (expires === undefined) return false;
    if (expires > this.#now()) return true;
    this.#expiries.delete(key);
    return false;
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
