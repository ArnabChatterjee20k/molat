import { readEmbedData, type EmbedAttrs, type EmbedData } from "../embed.ts";
import { findProvider, matchParsedUrl, parseEmbedUrl } from "../match.ts";
import type { EmbedProvider } from "../provider.ts";
import { defaultProviders } from "../providers/index.ts";
import { cleanText, cleanUrl } from "../text.ts";
import { UnfurlError, fetchPublic, type FetchPolicy } from "./fetch.ts";
import { readPageMeta, readPostMarkup, type PageMeta } from "./page.ts";

/** Where unfurl results are kept between requests. Any key-value store with expiry fits. */
export interface UnfurlCache {
  get(key: string): Promise<EmbedData | undefined> | EmbedData | undefined;
  set(key: string, value: EmbedData, ttlSeconds: number): Promise<void> | void;
}

export interface UnfurlOptions extends FetchPolicy {
  providers?: readonly EmbedProvider[];
  cache?: UnfurlCache;
  /** How long a result stays cached. Default one day. */
  ttlSeconds?: number;
  /** oEmbed access tokens by provider name, for providers that rate-limit tokenless calls (threads, instagram). */
  accessTokens?: Readonly<Record<string, string>>;
  /** Stops the unfurl early, e.g. when the client that asked for it has gone. */
  signal?: AbortSignal;
}

/**
 * An in-memory cache for one process; use a shared store across servers. It holds at most
 * `maxEntries` results and about `maxBytes` (each result counted as its JSON in UTF-16), and
 * forgets the least recently used first. One result can reach about 66 KB, so the byte cap is what
 * bounds memory.
 */
export function memoryCache(maxEntries = 1000, now: () => number = Date.now, maxBytes = 32 * 1024 * 1024): UnfurlCache {
  const entries = new Map<string, { value: EmbedData; expires: number; bytes: number }>();
  let total = 0;
  const remove = (key: string) => {
    const entry = entries.get(key);
    if (entry === undefined) return;
    entries.delete(key);
    total -= entry.bytes;
  };
  return {
    get(key) {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      remove(key);
      if (entry.expires <= now()) return undefined;
      entries.set(key, entry);
      total += entry.bytes;
      return entry.value;
    },
    set(key, value, ttlSeconds) {
      remove(key);
      const bytes = (key.length + JSON.stringify(value).length) * 2;
      if (bytes > maxBytes) return;
      entries.set(key, { value, expires: now() + ttlSeconds * 1000, bytes });
      total += bytes;
      for (const oldKey of entries.keys()) {
        if (entries.size <= maxEntries && total <= maxBytes) break;
        remove(oldKey);
      }
    },
  };
}

const HTML_TYPES = ["text/html", "application/xhtml+xml"];
const JSON_TYPES = ["application/json", "text/json", "application/json+oembed", "text/javascript"];

type OEmbed = Record<string, unknown>;

/** The oEmbed response and the URL it came from, which relative URLs in it resolve against. */
async function fetchOEmbed(endpoint: string, options: UnfurlOptions, signal: AbortSignal): Promise<{ json: OEmbed; base: string } | null> {
  const url = parseEmbedUrl(endpoint, options.ports);
  if (url === null) return null;
  try {
    const response = await fetchPublic(url, { accept: JSON_TYPES, signal }, options);
    const json: unknown = JSON.parse(response.body);
    return typeof json === "object" && json !== null && !Array.isArray(json) ? { json: json as OEmbed, base: response.url.href } : null;
  } catch (error) {
    if (error instanceof UnfurlError && error.code === "timeout") throw error;
    return null;
  }
}

async function fetchPage(url: URL, options: UnfurlOptions, signal: AbortSignal): Promise<{ url: URL; meta: PageMeta } | null> {
  try {
    const response = await fetchPublic(url, { accept: HTML_TYPES, allowPartial: true, signal }, options);
    return { url: response.url, meta: readPageMeta(response.body, response.url) };
  } catch (error) {
    if (error instanceof UnfurlError && error.code === "timeout") throw error;
    return null;
  }
}

function oembedEndpoint(provider: EmbedProvider, embed: EmbedAttrs, options: UnfurlOptions): string | null {
  if (provider.oembed === undefined) return null;
  const params = new URLSearchParams({ url: embed.url, format: "json" });
  if (provider.name === "x") params.set("dnt", "true");
  const token = options.accessTokens?.[provider.name];
  if (token !== undefined) params.set("access_token", token);
  return `${provider.oembed}?${params}`;
}

function merge(embed: EmbedAttrs, provider: EmbedProvider | undefined, fetched: { json: OEmbed; base: string } | null, page: PageMeta | null): EmbedData {
  const oembed = fetched?.json ?? null;
  const base = fetched?.base;
  const isPost = provider?.widget !== undefined;
  const isPhoto = oembed?.type === "photo";
  const html = isPost && typeof oembed?.html === "string" ? oembed.html : undefined;
  const pageImage = page?.image;
  const avatar = isPost && page?.cardType === "summary" ? pageImage : undefined;
  const data: Record<string, unknown> = {
    ...embed,
    title: oembed?.title ?? page?.title ?? embed.title,
    description: page?.description,
    siteName: oembed?.provider_name ?? page?.siteName ?? provider?.label,
    author: oembed?.author_name ?? page?.author,
    authorUrl: cleanUrl(oembed?.author_url, base),
    avatar,
    thumbnail: cleanUrl(oembed?.thumbnail_url, base) ?? embed.thumbnail ?? (avatar === undefined ? pageImage : undefined),
    image: isPhoto ? cleanUrl(oembed?.url, base) : avatar === undefined ? pageImage : undefined,
    published: page?.published,
    ...(html === undefined ? {} : readPostMarkup(html)),
    html,
  };
  if (embed.provider === "oembed" || embed.provider === "link") {
    data.width = oembed?.width;
    data.height = oembed?.height;
  }
  // Repair rather than drop: cleanText turns half of a surrogate pair into U+FFFD, which readEmbedData accepts.
  for (const field of ["title", "siteName", "author"] as const) if (typeof data[field] === "string") data[field] = cleanText(data[field], 300);
  return readEmbedData(data) ?? { ...embed };
}

/**
 * Everything worth showing about a URL: the provider match plus oEmbed and OpenGraph data, cleaned.
 * Only public addresses are fetched (see `fetchPublic`); the whole call shares one deadline.
 * Throws `UnfurlError` for a URL that can't be fetched at all.
 */
export async function unfurl(input: string, options: UnfurlOptions = {}): Promise<EmbedData> {
  const providers = options.providers ?? defaultProviders;
  const url = parseEmbedUrl(input, options.ports);
  if (url === null) throw new UnfurlError("invalid-url");
  const key = url.href;
  const cached = await options.cache?.get(key);
  if (cached !== undefined) return cached;
  const deadline = AbortSignal.timeout(options.timeoutMs ?? 5000);
  const signal = options.signal === undefined ? deadline : AbortSignal.any([deadline, options.signal]);

  let embed = matchParsedUrl(url, providers);
  let page: PageMeta | null = null;
  if (embed === null) {
    // Unknown page, or a short link that only says where it goes once followed.
    // Errors propagate here: the caller learns why the URL can't be unfurled.
    const response = await fetchPublic(url, { accept: HTML_TYPES, allowPartial: true, signal, stopAt: (next) => matchParsedUrl(next, providers) !== null }, options);
    const target = response.url.href === url.href ? null : matchParsedUrl(response.url, providers);
    if (target === null) {
      page = readPageMeta(response.body, response.url);
      embed = { provider: page.oembed === undefined ? "link" : "oembed", id: "", url: url.href };
    } else embed = target;
  }
  const provider = findProvider(embed.provider, providers);
  const endpoint = provider === undefined ? (page?.oembed ?? null) : oembedEndpoint(provider, embed, options);
  const oembed = endpoint === null ? null : await fetchOEmbed(endpoint, options, signal);
  if (oembed === null && embed.provider === "oembed") embed = { ...embed, provider: "link" };
  // Providers without oEmbed, and posts (for the author's avatar), read the page head too.
  if (page === null && provider !== undefined && (oembed === null || provider.widget !== undefined)) {
    const pageUrl = parseEmbedUrl(embed.url, options.ports);
    page = pageUrl === null ? null : ((await fetchPage(pageUrl, options, signal))?.meta ?? null);
  }
  const data = merge(embed, provider, oembed, page);
  // Nothing came back (provider down, network error): answer, but don't keep the bare result for a day.
  if (oembed !== null || page !== null) await options.cache?.set(key, data, options.ttlSeconds ?? 86_400);
  return data;
}

const STATUS: Readonly<Record<string, number>> = { "invalid-url": 400, "blocked-address": 400, "blocked-port": 400, timeout: 504 };

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff", ...headers },
  });
}

/**
 * A Fetch API handler: `GET ?url=<page>` answers with `EmbedData` as JSON.
 * Mount it on any runtime that speaks Request/Response and has Node's net APIs (Node, Bun, Deno with node: compat).
 */
export function createUnfurlHandler(options: UnfurlOptions = {}): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== "GET") return json({ error: "method-not-allowed" }, 405, { allow: "GET" });
    const target = new URL(request.url).searchParams.get("url");
    if (target === null || target === "") return json({ error: "invalid-url" }, 400);
    try {
      const data = await unfurl(target, options);
      return json(data, 200, { "cache-control": "public, max-age=3600" });
    } catch (error) {
      const code = error instanceof UnfurlError ? error.code : "network";
      return json({ error: code }, STATUS[code] ?? 502);
    }
  };
}
