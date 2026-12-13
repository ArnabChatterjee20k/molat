// Image uploads: `POST /assets/<documentId>` stores an image, `GET /assets/<documentId>/<name>` serves it back.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { imageTypeOf } from "@molat/embeds/server";
import { canEdit, type Authorize } from "./auth.ts";
import { TokenBucket, type Rate } from "./limits.ts";

/** Where uploaded images are kept. Keys are `<documentId>/<name>`; the type is never stored, it follows from the name. */
export interface AssetStorage {
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** The stored bytes, or null when there are none under `key`. */
  get(key: string): Promise<Uint8Array | null>;
}

export interface AssetOptions {
  storage: AssetStorage;
  /** Largest image accepted, in bytes. Default 10 MiB. */
  maxBytes?: number;
  /** Longest a body may take to arrive, in ms. Past it the upload is refused with 408. Default 30 s. */
  bodyTimeoutMs?: number;
  /** Uploads one actor may make. Past it: HTTP 429. Default 1 a second, 20 at once. */
  rate?: Rate;
  /** Uploads being read or stored at once, in all. Past it: HTTP 503. Default 8. */
  maxConcurrent?: number;
}

export interface AssetRouteOptions extends AssetOptions {
  authorize: Authorize;
  isDocumentId(id: string): boolean;
  /** Called when an upload is refused for its rate. */
  onRateLimited?(): void;
}

export interface AssetRoute {
  handle(request: IncomingMessage, response: ServerResponse, documentId: string, name: string | undefined): Promise<void>;
}

export const defaultMaxAssetBytes = 10 * 1024 * 1024;
export const defaultAssetRate: Rate = { perSecond: 1, burst: 20 };

/** The extension of each type served; the type of a stored image is read back from it. */
const extensionOf: Readonly<Record<string, string>> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif" };
const typeOf = new Map(Object.entries(extensionOf).map(([type, extension]) => [extension, type]));
/** What an upload is named: 128 random bits and the extension of its sniffed type. */
const assetName = /^([0-9a-f]{32})\.(png|jpg|gif|webp|avif)$/;
/** Where the route lives, and the part of it that names a file. */
export const assetPath = /^\/assets\/([^/]+)(?:\/([^/]+))?$/;

export function createAssetRoute(options: AssetRouteOptions): AssetRoute {
  const { storage, authorize } = options;
  const maxBytes = options.maxBytes ?? defaultMaxAssetBytes;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? 30_000;
  const rate = options.rate ?? defaultAssetRate;
  const maxConcurrent = options.maxConcurrent ?? 8;
  let running = 0;
  /** Per actor; an entry goes once its bucket is full again, which gives nobody extra tokens. */
  const buckets = new Map<string, TokenBucket>();
  const takeUpload = (actor: string): boolean => {
    if (buckets.size > 1000) for (const [key, bucket] of buckets) if (bucket.isFull()) buckets.delete(key);
    let bucket = buckets.get(actor);
    if (!bucket) buckets.set(actor, (bucket = new TokenBucket(rate)));
    return bucket.take(1);
  };

  async function upload(request: IncomingMessage, response: ServerResponse, documentId: string): Promise<void> {
    const given = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    const authorization = given === undefined ? null : await authorize(given, documentId);
    if (!authorization || (authorization.expiresAt !== undefined && Date.now() >= authorization.expiresAt)) {
      return void refuse(response, 401, "A valid bearer token for this document is required.", { "www-authenticate": "Bearer" });
    }
    if (!canEdit(authorization.access)) return void refuse(response, 403, "Uploading needs edit access to the document.");
    if (!takeUpload(authorization.actor)) {
      options.onRateLimited?.();
      return void refuse(response, 429, "Too many uploads; retry later.", { "retry-after": String(Math.max(1, Math.ceil(1 / rate.perSecond))) });
    }
    // Refused before any of the body is read.
    const declared = declaredLength(request);
    if (declared === "invalid") return void refuse(response, 400, "Content-Length must be a number of bytes.");
    if (declared !== null && declared > maxBytes) return void refuseAndClose(request, response, 413, `The image is larger than ${maxBytes} bytes.`);
    if (running >= maxConcurrent) return void refuse(response, 503, "Too many uploads at once; retry later.", { "retry-after": "1" });
    running++;
    try {
      const body = await readCapped(request, maxBytes, bodyTimeoutMs);
      if (body === "too-large") return void refuseAndClose(request, response, 413, `The image is larger than ${maxBytes} bytes.`);
      if (body === "too-slow") return void refuseAndClose(request, response, 408, "The image took too long to arrive.");
      const type = imageTypeOf(body);
      if (type === null) return void refuse(response, 415, "Only PNG, JPEG, GIF, WebP and AVIF images can be uploaded.");
      const name = `${randomBytes(16).toString("hex")}.${extensionOf[type]}`;
      await storage.put(`${documentId}/${name}`, body);
      response
        .writeHead(201, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" })
        .end(JSON.stringify({ url: `/assets/${documentId}/${name}` }));
    } finally {
      running--;
    }
  }

  async function serve(request: IncomingMessage, response: ServerResponse, documentId: string, name: string): Promise<void> {
    const parts = assetName.exec(name);
    if (!parts) return void response.writeHead(404).end();
    const bytes = await storage.get(`${documentId}/${name}`);
    if (!bytes) return void response.writeHead(404).end();
    // An <img> sends no token: the 128-bit name is what grants reading. Type, disposition and name come from
    // what was sniffed at upload (the extension), never from the uploader.
    response.writeHead(200, {
      "content-type": typeOf.get(parts[2]!)!,
      "content-length": String(bytes.byteLength),
      "x-content-type-options": "nosniff",
      "content-disposition": `inline; filename="${name}"`,
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "cross-origin",
      "cache-control": "public, max-age=31536000, immutable",
    });
    response.end(request.method === "HEAD" ? undefined : bytes);
  }

  return {
    async handle(request, response, documentId, name) {
      if (!options.isDocumentId(documentId)) return void response.writeHead(404).end();
      if (name === undefined) {
        if (request.method !== "POST") return void refuse(response, 405, "Use POST.", { allow: "POST" });
        return upload(request, response, documentId);
      }
      if (request.method !== "GET" && request.method !== "HEAD") return void refuse(response, 405, "Use GET.", { allow: "GET, HEAD" });
      return serve(request, response, documentId, name);
    },
  };
}

/** An S3-compatible bucket, under the `assets/` prefix. */
export function createS3AssetStorage(s3: S3Client, bucket: string): AssetStorage {
  return {
    async put(key, bytes) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: `assets/${key}`, Body: bytes }));
    },
    async get(key) {
      try {
        const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `assets/${key}` }));
        return object.Body ? await object.Body.transformToByteArray() : null;
      } catch (error) {
        if ((error as { name?: string }).name === "NoSuchKey") return null;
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
    async get(key) {
      return objects.get(key) ?? null;
    },
  };
}

/** The declared body length; null when absent (chunked), "invalid" when it isn't a plain number. */
function declaredLength(request: IncomingMessage): number | null | "invalid" {
  const header = request.headers["content-length"];
  if (header === undefined) return null;
  return /^\d{1,15}$/.test(header) ? Number(header) : "invalid";
}

/**
 * Reads the body into one buffer, never holding more than `maxBytes`: it stops at the first byte past the cap
 * or when `timeoutMs` has passed, whichever comes first, and keeps nothing of what it had read.
 */
function readCapped(request: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<Buffer | "too-large" | "too-slow"> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (result: Buffer | "too-large" | "too-slow") => {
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
    const onError = (error: Error) => {
      clearTimeout(timer);
      reject(error);
    };
    // A client that hangs up mid-body is a failed read, not a short image.
    const onClose = () => onError(new Error("the client closed the connection before the body ended"));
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
function refuseAndClose(request: IncomingMessage, response: ServerResponse, status: number, message: string): void {
  refuse(response, status, message, { connection: "close" });
  response.once("finish", () => request.destroy());
}
