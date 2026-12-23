// Uploads: `POST /assets/<documentId>` stores an image (or, with `?kind=`, a video, a sound or any file),
// `GET /assets/<documentId>/<name>` serves it back, and `DELETE` takes back a recent upload that its document doesn't use.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { imageSizeOf, imageTypeOf } from "@molat/embeds/server";
import { canEdit, type Authorize } from "./auth.ts";
import { mediaName } from "@molat/engine";
import { defaultImageLimits } from "./image.ts";
import { TokenBucket, type Rate } from "./limits.ts";
import { playableExtensionOf, playableTypes } from "./media.ts";

/** Where uploads are kept. Keys are `<documentId>/<name>`; the type is never stored, it follows from the name. */
export interface AssetStorage {
  /** Stores `bytes`. `signal` aborts when the upload's deadline passes; a store that can't stop early may ignore it. */
  put(key: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** The size in bytes of what is stored under `key`, or null when there is nothing. Reads none of the content. */
  sizeOf(key: string): Promise<number | null>;
  /**
   * What is stored under `key` as a stream, or null when there is nothing. Stopping the iteration early releases it.
   * With `range`, only those bytes; a store that can't do that gives all of them.
   */
  open(key: string, range?: ByteRange): Promise<StoredAsset | null>;
  /** Deletes what is stored under `key`; nothing there is no error. Without it, uploads can't be taken back. */
  remove?(key: string): Promise<void>;
}

/** Part of a file: its first and its last byte, both included. */
export interface ByteRange {
  readonly start: number;
  readonly end: number;
}

/** A stored file being read: the size of what is read, known before the first byte, and its content in order. */
export interface StoredAsset {
  readonly size: number;
  readonly body: AsyncIterable<Uint8Array>;
}

export interface AssetOptions {
  storage: AssetStorage;
  /** Largest file accepted, in bytes. Default 10 MiB. */
  maxBytes?: number;
  /** Longest a body may take to arrive, in ms. Past it the upload is refused with 408. Default 30 s. */
  bodyTimeoutMs?: number;
  /** Uploads one actor may make. Past it: HTTP 429. Default 1 a second, 20 at once. */
  rate?: Rate;
  /** Uploads being read or stored at once, in all. Past it: HTTP 503. Default 8. */
  maxConcurrent?: number;
  /** Uploads one actor may have being read or stored at once. Past it: HTTP 429. Default 2. */
  maxConcurrentPerActor?: number;
  /** Largest image a header may claim, in pixels (width × height). Past it: HTTP 413. Default 40 million, as for `/image`. */
  maxPixels?: number;
  /** Longest storing or removing an image may take, in ms. Past it the request is refused with 504, and an upload's slot is freed. Default 30 s. */
  putTimeoutMs?: number;
}

export interface AssetRouteOptions extends AssetOptions {
  authorize: Authorize;
  isDocumentId(id: string): boolean;
  /** Whether the live document holds `text` anywhere, or null when it can't be read now. */
  documentHolds(documentId: string, text: string): Promise<boolean | null>;
  /** Called when an upload or a removal is refused for its rate. */
  onRateLimited?(): void;
}

export interface AssetRoute {
  handle(request: IncomingMessage, response: ServerResponse, documentId: string, name: string | undefined): Promise<void>;
}

export const defaultMaxAssetBytes = 10 * 1024 * 1024;
/** Longest side a header may claim, as for `/image`. */
const maxSide = 16_384;
export const defaultAssetRate: Rate = { perSecond: 1, burst: 20 };

/** What an uploader says a file is for. An image is the default. */
const kinds: ReadonlySet<string | null> = new Set([null, "image", "video", "audio", "file"]);
/** The extension of any other file: it is only ever downloaded. */
const downloadExtension = "bin";

/** How long after an upload its uploader may take it back, and how many uploads are remembered for that. */
const removableForMs = 60 * 60_000;
const maxRemovable = 10_000;

/** The extension of each image type served; the type of a stored file is read back from it. */
const extensionOf: Readonly<Record<string, string>> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif" };
const typeOf = new Map([...Object.entries(extensionOf).map(([type, extension]): [string, string] => [extension, type]), ...Object.entries(playableTypes), [downloadExtension, "application/octet-stream"]]);
/** What an upload is named: 128 random bits and the extension of its sniffed type. */
const assetName = new RegExp(`^([0-9a-f]{32})\\.(${[...typeOf.keys()].join("|")})$`);
/** Where the route lives, and the part of it that names a file. */
export const assetPath = /^\/assets\/([^/]+)(?:\/([^/]+))?$/;

export function createAssetRoute(options: AssetRouteOptions): AssetRoute {
  const { storage, authorize } = options;
  const maxBytes = options.maxBytes ?? defaultMaxAssetBytes;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? 30_000;
  const rate = options.rate ?? defaultAssetRate;
  const maxConcurrent = options.maxConcurrent ?? 8;
  const maxConcurrentPerActor = options.maxConcurrentPerActor ?? 2;
  const maxPixels = options.maxPixels ?? defaultImageLimits.maxPixels;
  const putTimeoutMs = options.putTimeoutMs ?? 30_000;
  let running = 0;
  /** Uploads being read or stored, by actor; an entry goes when its count reaches 0. */
  const runningByActor = new Map<string, number>();
  /** Per actor; an entry goes once its bucket is full again, which gives nobody extra tokens. */
  const buckets = new Map<string, TokenBucket>();
  /** Recent uploads by key, oldest first: only these can be removed. In memory, so a restart keeps every file. */
  const recent = new Map<string, { readonly actor: string; readonly until: number }>();
  const takeUpload = (actor: string): boolean => {
    if (buckets.size > 1000) for (const [key, bucket] of buckets) if (bucket.isFull()) buckets.delete(key);
    let bucket = buckets.get(actor);
    if (!bucket) buckets.set(actor, (bucket = new TokenBucket(rate)));
    return bucket.take(1);
  };

  /** Who asks, when their token gives edit access to the document; null once the request is refused. */
  async function editorOf(request: IncomingMessage, response: ServerResponse, documentId: string): Promise<string | null> {
    const given = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    const authorization = given === undefined ? null : await authorize(given, documentId);
    if (!authorization || (authorization.expiresAt !== undefined && Date.now() >= authorization.expiresAt)) {
      refuseAndClose(request, response, 401, "A valid bearer token for this document is required.", { "www-authenticate": "Bearer" });
      return null;
    }
    if (canEdit(authorization.access)) return authorization.actor;
    refuseAndClose(request, response, 403, "Uploading needs edit access to the document.");
    return null;
  }

  /**
   * Deletes an upload that was dropped before it was put in the document. Only its uploader can, within an hour, and only
   * while the document doesn't hold its name. The caller promises that it never did, so no saved version uses it either.
   */
  async function remove(request: IncomingMessage, response: ServerResponse, documentId: string, name: string, discard: (key: string) => Promise<void>): Promise<void> {
    const actor = await editorOf(request, response, documentId);
    if (actor === null) return;
    if (!takeUpload(actor)) {
      options.onRateLimited?.();
      return void refuseAndClose(request, response, 429, "Too many uploads; retry later.", { "retry-after": String(Math.max(1, Math.ceil(1 / rate.perSecond))) });
    }
    const key = `${documentId}/${name}`;
    const uploaded = recent.get(key);
    if (uploaded?.actor !== actor || uploaded.until < Date.now()) return void refuseAndClose(request, response, 403, "Only a recent upload of yours can be removed.");
    const isUsed = await options.documentHolds(documentId, name);
    if (isUsed === null) return void refuseAndClose(request, response, 503, "The document could not be read; retry later.", { "retry-after": "1" });
    if (isUsed) return void refuseAndClose(request, response, 403, "The document uses this file.");
    if ((await within(putTimeoutMs, () => discard(key))) === "too-slow") return void refuseAndClose(request, response, 504, "Removing the file took too long; retry later.");
    response.writeHead(204, { "cache-control": "no-store" }).end();
  }

  async function upload(request: IncomingMessage, response: ServerResponse, documentId: string, kind: string | null): Promise<void> {
    // Every refusal ends the connection, so what the client still sends is not read.
    const actor = await editorOf(request, response, documentId);
    if (actor === null) return;
    // The cap on uploads in flight comes before the budget, so a refused request spends nothing.
    if ((runningByActor.get(actor) ?? 0) >= maxConcurrentPerActor) {
      return void refuseAndClose(request, response, 429, "Too many of your uploads are in progress; retry later.", { "retry-after": "1" });
    }
    if (!takeUpload(actor)) {
      options.onRateLimited?.();
      return void refuseAndClose(request, response, 429, "Too many uploads; retry later.", { "retry-after": String(Math.max(1, Math.ceil(1 / rate.perSecond))) });
    }
    // Refused before any of the body is read.
    const declared = declaredLength(request);
    if (declared === "invalid") return void refuseAndClose(request, response, 400, "Content-Length must be a number of bytes.");
    if (declared !== null && declared > maxBytes) return void refuseAndClose(request, response, 413, `The file is larger than ${maxBytes} bytes.`);
    if (running >= maxConcurrent) return void refuseAndClose(request, response, 503, "Too many uploads at once; retry later.", { "retry-after": "1" });
    running++;
    runningByActor.set(actor, (runningByActor.get(actor) ?? 0) + 1);
    try {
      const body = await readCapped(request, maxBytes, bodyTimeoutMs);
      // Nobody is left to answer; this is not an error of ours.
      if (body === "client-gone") return;
      if (body === "too-large") return void refuseAndClose(request, response, 413, `The file is larger than ${maxBytes} bytes.`);
      if (body === "too-slow") return void refuseAndClose(request, response, 408, "The file took too long to arrive.");
      const accepted = kind === "file" ? downloadExtension : kind === "video" || kind === "audio" ? playable(body) : image(body);
      if (typeof accepted !== "string") return void refuseAndClose(request, response, accepted.status, accepted.message);
      const name = `${randomBytes(16).toString("hex")}.${accepted}`;
      if ((await within(putTimeoutMs, (signal) => storage.put(`${documentId}/${name}`, body, signal))) === "too-slow") {
        return void refuseAndClose(request, response, 504, "Storing the file took too long; retry later.");
      }
      recent.set(`${documentId}/${name}`, { actor, until: Date.now() + removableForMs });
      if (recent.size > maxRemovable) recent.delete(recent.keys().next().value!);
      response
        .writeHead(201, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" })
        .end(JSON.stringify({ url: `/assets/${documentId}/${name}` }));
    } finally {
      running--;
      const left = (runningByActor.get(actor) ?? 1) - 1;
      if (left > 0) runningByActor.set(actor, left);
      else runningByActor.delete(actor);
    }
  }

  /** The extension an image is stored under, or why it isn't. */
  function image(body: Uint8Array): string | Refusal {
    const type = imageTypeOf(body);
    if (type === null) return { status: 415, message: "Only PNG, JPEG, GIF, WebP and AVIF images can be uploaded." };
    // The header's claim decides: a file that can't say how big it is, or says too big, is never kept.
    const size = imageSizeOf(body, type);
    if (size === null) return { status: 415, message: "The image's size can't be read; the file is damaged or cut short." };
    if (size.width > maxSide || size.height > maxSide || size.width * size.height > maxPixels) {
      return { status: 413, message: `The image is ${size.width}×${size.height} pixels, more than is accepted.` };
    }
    return extensionOf[type]!;
  }

  async function serve(request: IncomingMessage, response: ServerResponse, documentId: string, name: string, savedAs: string | null): Promise<void> {
    const parts = assetName.exec(name);
    if (!parts) return void response.writeHead(404).end();
    const key = `${documentId}/${name}`;
    const isHead = request.method === "HEAD";
    // A player asks for the part it is about to play, so that someone can skip ahead.
    const wanted = isHead ? undefined : request.headers.range;
    const total = wanted === undefined ? null : await storage.sizeOf(key);
    const range = wanted === undefined || total === null ? null : rangeOf(wanted, total);
    if (range === "outside") return void refuse(response, 416, "The file has no such part.", { "content-range": `bytes */${total}` });
    // HEAD asks the store for the size alone; GET streams the content, never holding the whole file.
    const stored = isHead ? await sizeOnly(storage, key) : await storage.open(key, range ?? undefined);
    if (!stored) return void response.writeHead(404).end();
    const isPart = range !== null && stored.size === range.end - range.start + 1;
    // An <img> sends no token: the 128-bit name is what grants reading. Type and disposition come from what was
    // sniffed at upload (the extension), never from the uploader. A download may be saved under the name its link asks for.
    const isDownload = parts[2] === downloadExtension;
    response.writeHead(isPart ? 206 : 200, {
      "content-type": typeOf.get(parts[2]!)!,
      "content-length": String(stored.size),
      "accept-ranges": "bytes",
      ...(isPart ? { "content-range": `bytes ${range.start}-${range.end}/${total}` } : {}),
      "x-content-type-options": "nosniff",
      "content-disposition": isDownload ? `attachment; filename="${name}"${savedNameOf(savedAs)}` : `inline; filename="${name}"`,
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "cross-origin",
      "cache-control": "public, max-age=31536000, immutable",
    });
    if (stored.body === null) return void response.end();
    try {
      // On a client that hangs up, pipeline stops the source, which releases the stored object.
      await pipeline(Readable.from(stored.body, { objectMode: false }), response);
    } catch (error) {
      if (response.destroyed || (error as { code?: string }).code === "ERR_STREAM_PREMATURE_CLOSE") return;
      throw error;
    }
  }

  return {
    async handle(request, response, documentId, name) {
      const query = new URL(request.url ?? "/", "http://localhost").searchParams;
      if (!options.isDocumentId(documentId)) return void response.writeHead(404).end();
      if (name === undefined) {
        if (request.method !== "POST") return void refuse(response, 405, "Use POST.", { allow: "POST" });
        const kind = query.get("kind");
        if (!kinds.has(kind)) return void refuseAndClose(request, response, 400, "The kind of upload is image, video, audio or file.");
        return upload(request, response, documentId, kind);
      }
      if (request.method === "DELETE" && storage.remove) return remove(request, response, documentId, name, (key) => storage.remove!(key));
      if (request.method !== "GET" && request.method !== "HEAD") return void refuse(response, 405, "Use GET.", { allow: storage.remove ? "GET, HEAD, DELETE" : "GET, HEAD" });
      return serve(request, response, documentId, name, query.get("name"));
    },
  };
}

interface Refusal {
  readonly status: number;
  readonly message: string;
}

/** The extension a video or a sound is stored under, or why it isn't. */
function playable(body: Uint8Array): string | Refusal {
  return playableExtensionOf(body) ?? { status: 415, message: "Only videos and sounds a browser plays can be uploaded: MP4, MOV, WebM, MP3, M4A, AAC, WAV, Ogg and FLAC." };
}

/** The part a Range header asks for: null for what isn't one range of bytes, "outside" when the file has no such part. */
function rangeOf(header: string, total: number): ByteRange | "outside" | null {
  const [, first, last] = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header) ?? [];
  if (first === undefined || last === undefined || (first === "" && last === "")) return null;
  const start = first === "" ? Math.max(0, total - Number(last)) : Number(first);
  const end = first === "" || last === "" ? total - 1 : Math.min(Number(last), total - 1);
  if (first !== "" && last !== "" && Number(last) < start) return null;
  return start > end ? "outside" : { start, end };
}

/** The part of Content-Disposition that names what is saved, or "" for a link that asks for no name. */
function savedNameOf(name: string | null): string {
  const plain = name === null ? "" : mediaName({ name });
  return plain && `; filename*=UTF-8''${encodeURIComponent(plain).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/** An S3-compatible bucket, under the `assets/` prefix. */
export function createS3AssetStorage(s3: S3Client, bucket: string): AssetStorage {
  const isMissing = (error: unknown) => ["NoSuchKey", "NotFound"].includes((error as { name?: string }).name ?? "");
  return {
    async put(key, bytes, signal) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: `assets/${key}`, Body: bytes }), signal === undefined ? {} : { abortSignal: signal });
    },
    async remove(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: `assets/${key}` }));
    },
    async sizeOf(key) {
      try {
        return (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: `assets/${key}` }))).ContentLength ?? null;
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async open(key, range) {
      try {
        const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `assets/${key}`, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) }));
        if (!object.Body) return null;
        // In Node the body is a Readable, which is an async iterable of bytes.
        const body = object.Body as unknown as AsyncIterable<Uint8Array> & { destroy?(): void };
        if (object.ContentLength === undefined) {
          body.destroy?.();
          throw new Error("the bucket did not say how long the object is");
        }
        return { size: object.ContentLength, body };
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
  };
}

/** Storage in memory, for tests and local runs without a bucket. */
export function createMemoryAssetStorage(): AssetStorage & { readonly objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(key, bytes) {
      objects.set(key, bytes);
    },
    async remove(key) {
      objects.delete(key);
    },
    async sizeOf(key) {
      return objects.get(key)?.byteLength ?? null;
    },
    async open(key, range) {
      const stored = objects.get(key);
      const bytes = range ? stored?.subarray(range.start, range.end + 1) : stored;
      return bytes === undefined ? null : { size: bytes.byteLength, body: (async function* () { yield bytes; })() };
    },
  };
}

/** The size of a stored file, shaped like an opened one but with no content to read. */
async function sizeOnly(storage: AssetStorage, key: string): Promise<{ size: number; body: null } | null> {
  const size = await storage.sizeOf(key);
  return size === null ? null : { size, body: null };
}

/** Runs `work` with a signal that aborts after `ms`; "too-slow" when it hasn't finished by then, whether or not `work` heeds the signal. */
async function within(ms: number, work: (signal: AbortSignal) => Promise<void>): Promise<"done" | "too-slow"> {
  const signal = AbortSignal.timeout(ms);
  const done = work(signal).then(() => "done" as const);
  // If the deadline wins, the work's own failure (usually the abort) is not news.
  done.catch(() => {});
  const late = new Promise<"too-slow">((resolve) => signal.addEventListener("abort", () => resolve("too-slow"), { once: true }));
  return Promise.race([done, late]);
}

/** The declared body length; null when absent (chunked), "invalid" when it isn't a plain number. */
function declaredLength(request: IncomingMessage): number | null | "invalid" {
  const header = request.headers["content-length"];
  if (header === undefined) return null;
  return /^\d{1,15}$/.test(header) ? Number(header) : "invalid";
}

/**
 * Reads the body into one buffer, never holding more than `maxBytes`: it stops at the first byte past the cap
 * or when `timeoutMs` has passed, whichever comes first, and keeps nothing of what it had read. It answers
 * "client-gone" when the client hangs up first.
 */
function readCapped(request: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<Buffer | "too-large" | "too-slow" | "client-gone"> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (result: Buffer | "too-large" | "too-slow" | "client-gone") => {
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("close", onClose);
      // A client that hangs up after the cap or deadline must not raise an unhandled error.
      request.on("error", () => {});
      request.pause();
      resolve(result);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maxBytes) return finish("too-large");
      chunks.push(chunk);
    };
    const onEnd = () => finish(Buffer.concat(chunks, size));
    // A client that hangs up mid-body (a reset, or a close before the end) has nobody left to answer.
    const onError = () => finish("client-gone");
    const onClose = () => finish("client-gone");
    const timer = setTimeout(() => finish("too-slow"), timeoutMs);
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
    request.on("close", onClose);
  });
}

function refuse(response: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  response
    .writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers })
    .end(JSON.stringify({ error: message }));
}

/** Refuses and ends the connection once the answer is sent, so what the client still sends is not read. */
function refuseAndClose(request: IncomingMessage, response: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  refuse(response, status, message, { ...headers, connection: "close" });
  // A client that resets while the connection closes is not an error.
  request.on("error", () => {});
  response.once("finish", () => request.destroy());
}
