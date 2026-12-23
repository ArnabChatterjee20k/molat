import { lookup } from "node:dns/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { pipeline, type Readable } from "node:stream";
import { isPublicAddress } from "./address.ts";

export type UnfurlErrorCode =
  | "invalid-url"
  | "blocked-address"
  | "blocked-port"
  | "too-many-redirects"
  | "blocked-redirect"
  | "timeout"
  | "too-large"
  | "unsupported-content"
  | "upstream-status"
  | "network";

/** Why an unfurl failed. The message is neutral and safe to log. */
export class UnfurlError extends Error {
  readonly code: UnfurlErrorCode;
  /** The HTTP status the upstream answered, for "upstream-status". */
  readonly status?: number;

  // No parameter properties: Node runs this file by stripping types, which can't rewrite them.
  constructor(code: UnfurlErrorCode, message: string = code, status?: number) {
    super(message);
    this.code = code;
    if (status !== undefined) this.status = status;
    this.name = "UnfurlError";
  }
}

/** Limits for every outgoing request. */
export interface FetchPolicy {
  /** Resolves a hostname to all its addresses. Defaults to the system resolver. */
  resolve?: (hostname: string) => Promise<readonly string[]>;
  /** Whether an address may be connected to. Defaults to `isPublicAddress`. */
  isAllowedAddress?: (address: string) => boolean;
  /** Ports that may be used. Default: 80 and 443. */
  ports?: readonly number[];
  /** For the whole unfurl, every hop included. Default 5000 ms. */
  timeoutMs?: number;
  /** Largest body read, after decompression. Default 1 MB. */
  maxBytes?: number;
  /** Default 5. */
  maxRedirects?: number;
  userAgent?: string;
}

/** What to fetch and how much of it. */
export interface PublicRequest {
  /** Accepted media types, e.g. ["text/html"]. An empty string also accepts a response that names no type. */
  readonly accept: readonly string[];
  /** Keep the first `maxBytes` of a longer body instead of failing (enough for an HTML head). */
  readonly allowPartial?: boolean;
  /** Shared deadline. Defaults to a new one of `timeoutMs`. */
  readonly signal?: AbortSignal;
  /** Stops before following a redirect to a URL this returns true for, and returns that URL with an empty body. */
  readonly stopAt?: (url: URL) => boolean;
  /** "bytes" leaves `body` empty and returns the raw `bytes` only, for images. Default "text". */
  readonly as?: "text" | "bytes";
}

export interface PublicResponse {
  /** Where the content came from, after redirects. */
  readonly url: URL;
  readonly contentType: string;
  /** The body decoded as text, or "" when the request asked for bytes. */
  readonly body: string;
  /** The body as received, after decompression. */
  readonly bytes: Uint8Array;
}

const DEFAULT_PORTS: readonly number[] = [80, 443];

async function systemResolve(hostname: string): Promise<readonly string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

function portOf(url: URL): number {
  return url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
}

/** Resolves a URL's host and checks every address. Returns the one to connect to. */
async function checkedAddress(url: URL, policy: FetchPolicy, signal: AbortSignal): Promise<string> {
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UnfurlError("invalid-url");
  if (url.username !== "" || url.password !== "") throw new UnfurlError("invalid-url");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const isAllowed = policy.isAllowedAddress ?? isPublicAddress;
  const resolving = isIP(host) === 0 ? (policy.resolve ?? systemResolve)(host) : Promise.resolve([host]);
  const aborted = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(new UnfurlError("timeout"));
    signal.addEventListener("abort", () => reject(new UnfurlError("timeout")), { once: true });
  });
  aborted.catch(() => undefined);
  let addresses: readonly string[];
  try {
    addresses = await Promise.race([resolving, aborted]);
  } catch (error) {
    if (error instanceof UnfurlError) throw error;
    throw new UnfurlError("network", "The host could not be resolved");
  }
  // Every address must pass: a name that also resolves to a private address is refused outright.
  if (addresses.length === 0 || !addresses.every((address) => isAllowed(address))) throw new UnfurlError("blocked-address");
  if (!(policy.ports ?? DEFAULT_PORTS).includes(portOf(url))) throw new UnfurlError("blocked-port");
  return addresses[0]!;
}

function send(url: URL, address: string, accept: string, policy: FetchPolicy, signal: AbortSignal): Promise<IncomingMessage> {
  const family = isIP(address);
  // Connect to the address that was checked, never to a fresh lookup of the name.
  const pinned: LookupFunction = (_hostname, options, callback) => {
    if (options.all) (callback as (error: null, addresses: { address: string; family: number }[]) => void)(null, [{ address, family }]);
    else callback(null, address, family);
  };
  const client = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: portOf(url),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        agent: false,
        lookup: pinned,
        signal,
        headers: {
          accept,
          "accept-encoding": "gzip, deflate, br",
          "accept-language": "en",
          "user-agent": policy.userAgent ?? "MolatUnfurl/1.0",
        },
      },
      resolve,
    );
    request.on("error", (error) => reject(signal.aborted ? new UnfurlError("timeout") : error instanceof UnfurlError ? error : new UnfurlError("network", "The request failed")));
    request.end();
  });
}

async function readBody(response: IncomingMessage, maxBytes: number, allowPartial: boolean): Promise<Buffer> {
  const encoding = String(response.headers["content-encoding"] ?? "").toLowerCase();
  const decompressor = encoding === "gzip" || encoding === "x-gzip" ? createGunzip() : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : null;
  // pipeline, not pipe: an aborted response must also end the decompressor, or reading waits forever.
  const stream: Readable = decompressor === null ? response : pipeline(response, decompressor, () => undefined);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const buffer = chunk as Buffer;
      if (size + buffer.length > maxBytes) {
        if (!allowPartial) throw new UnfurlError("too-large");
        chunks.push(buffer.subarray(0, maxBytes - size));
        size = maxBytes;
        break;
      }
      chunks.push(buffer);
      size += buffer.length;
    }
  } catch (error) {
    throw error instanceof UnfurlError ? error : new UnfurlError("network", "The response could not be read");
  } finally {
    response.destroy();
  }
  return Buffer.concat(chunks, size);
}

function decode(body: Buffer, contentType: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

/**
 * GETs a URL on the public internet only.
 * Each hop: resolve, check every address, connect to the checked one; redirects are followed by hand and checked again.
 */
export async function fetchPublic(url: URL, request: PublicRequest, policy: FetchPolicy = {}): Promise<PublicResponse> {
  const { accept: types, allowPartial = false } = request;
  const deadline = request.signal ?? AbortSignal.timeout(policy.timeoutMs ?? 5000);
  const maxRedirects = policy.maxRedirects ?? 5;
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const address = await checkedAddress(current, policy, deadline);
    const response = await send(current, address, types.filter((type) => type !== "").join(", "), policy, deadline);
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400 && status !== 304) {
      response.destroy();
      const location = response.headers.location;
      if (location === undefined) throw new UnfurlError("upstream-status", `Redirect ${status} without a location`, status);
      try {
        current = new URL(location, current);
      } catch {
        throw new UnfurlError("invalid-url");
      }
      current.hash = "";
      if (request.stopAt?.(current) === true) return { url: current, contentType: "", body: "", bytes: new Uint8Array() };
      continue;
    }
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new UnfurlError("upstream-status", `Upstream answered ${status}`, status);
    }
    const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
    const mediaType = contentType.split(";")[0]!.trim();
    if (!types.includes(mediaType)) {
      response.destroy();
      throw new UnfurlError("unsupported-content", `Unsupported content type ${mediaType.slice(0, 100) || "(none)"}`);
    }
    const length = Number(response.headers["content-length"]);
    const maxBytes = policy.maxBytes ?? 1_000_000;
    if (!allowPartial && Number.isFinite(length) && length > maxBytes) {
      response.destroy();
      throw new UnfurlError("too-large");
    }
    let body: Buffer;
    try {
      body = await readBody(response, maxBytes, allowPartial);
    } catch (error) {
      throw deadline.aborted ? new UnfurlError("timeout") : error;
    }
    return { url: current, contentType, body: request.as === "bytes" ? "" : decode(body, contentType), bytes: body };
  }
  throw new UnfurlError("too-many-redirects");
}
