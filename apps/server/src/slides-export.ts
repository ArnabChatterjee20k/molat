// Slide downloads: `GET /export/<documentId>/slides.pptx` writes the live document as a PowerPoint deck, one
// slide per heading at the split level or horizontal rule, the same split as the presentation element.
import type { IncomingMessage, ServerResponse } from "node:http";
import { exportPptx } from "@molat/convert";
import { defaultSchemaSpec, type Doc } from "@molat/engine";
import { checkExportSize, PdfExportError } from "@molat/pdf";
import { readDoc as readSyncedDoc } from "@molat/sync";
import type { Authorize } from "./auth.ts";
import { TokenBucket, type Rate } from "./limits.ts";
import { logEvent } from "./log.ts";
import type { Room } from "./room.ts";

export interface SlidesExportOptions {
  /** Downloads one actor may make, across documents. Past it: HTTP 429. Default 1 a second, 10 at once. */
  rate?: Rate;
  /** Downloads written at once, in all. Past it: HTTP 503. Default 2. */
  maxConcurrent?: number;
  /** Largest file sent, in bytes. A larger deck is refused with 413. Default 32 MiB. */
  maxOutputBytes?: number;
}

/** What the route needs from the server around it. */
export interface SlidesExportRouteOptions extends SlidesExportOptions {
  authorize: Authorize;
  isDocumentId(id: string): boolean;
  /** Holds the document's room until `release` is called; null while the server is shutting down. */
  openRoom(documentId: string): { room: Promise<Room>; release(): void } | null;
  /** Called when a download is refused for its rate. */
  onRateLimited?(): void;
}

export interface SlidesExportRoute {
  handle(request: IncomingMessage, response: ServerResponse, documentId: string): Promise<void>;
}

/** Where the route lives. */
export const slidesExportPath = /^\/export\/([^/]+)\/slides\.pptx$/;
export const defaultSlidesExportRate: Rate = { perSecond: 1, burst: 10 };
export const defaultMaxSlidesExportBytes = 32 * 1024 * 1024;
/** Longest request URL read; the only input is the path and two short options. */
const maxUrlLength = 2048;
const pptxType = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const notesTypePattern = /^[A-Za-z0-9_-]{1,100}$/;

export function createSlidesExportRoute(options: SlidesExportRouteOptions): SlidesExportRoute {
  const rate = options.rate ?? defaultSlidesExportRate;
  const maxConcurrent = options.maxConcurrent ?? 2;
  const maxOutputBytes = options.maxOutputBytes ?? defaultMaxSlidesExportBytes;
  let running = 0;
  /** Per actor; an entry goes once its bucket is full again, which gives nobody extra tokens. */
  const buckets = new Map<string, TokenBucket>();

  const takeDownload = (actor: string): boolean => {
    if (buckets.size > 1000) for (const [key, bucket] of buckets) if (bucket.isFull()) buckets.delete(key);
    let bucket = buckets.get(actor);
    if (!bucket) buckets.set(actor, (bucket = new TokenBucket(rate)));
    return bucket.take(1);
  };

  async function handle(request: IncomingMessage, response: ServerResponse, documentId: string): Promise<void> {
    if (request.method !== "GET") return refuse(response, 405, "invalid_request", "Use GET.", { allow: "GET" });
    if ((request.url ?? "").length > maxUrlLength) return refuse(response, 414, "invalid_request", `The URL is longer than ${maxUrlLength} characters.`);
    // A download takes no body: one that comes with a body is refused before any of it is read.
    const length = request.headers["content-length"];
    if ((length !== undefined && length !== "0") || request.headers["transfer-encoding"] !== undefined) {
      return refuse(response, 413, "invalid_request", "A download takes no request body.", { connection: "close" });
    }
    if (!options.isDocumentId(documentId)) return void response.writeHead(404).end();
    const given = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    const authorization = given === undefined ? null : await options.authorize(given, documentId);
    if (!authorization || (authorization.expiresAt !== undefined && Date.now() >= authorization.expiresAt)) {
      return refuse(response, 401, "unauthorized", "A valid bearer token for this document is required.", { "www-authenticate": "Bearer" });
    }
    const query = new URL(request.url ?? "/", "http://localhost").searchParams;
    const headingLevel = query.get("headingLevel");
    if (headingLevel !== null && !/^[1-6]$/.test(headingLevel)) return refuse(response, 400, "invalid_request", "headingLevel must be a whole number from 1 to 6.");
    const notesType = query.get("notesType");
    if (notesType !== null && !notesTypePattern.test(notesType)) {
      return refuse(response, 400, "invalid_request", "notesType must be a block type name of 1 to 100 letters, digits, - or _.");
    }
    if (!takeDownload(authorization.actor)) {
      options.onRateLimited?.();
      return refuse(response, 429, "rate_limited", "Too many downloads; retry later.", { "retry-after": String(Math.max(1, Math.ceil(1 / rate.perSecond))) });
    }
    if (running >= maxConcurrent) return refuse(response, 503, "unavailable", "The server is busy; retry later.", { "retry-after": "1" });
    const held = options.openRoom(documentId);
    if (!held) return refuse(response, 503, "unavailable", "The server is shutting down.");
    running++;
    try {
      let doc: Doc;
      try {
        doc = readSyncedDoc((await held.room).doc, defaultSchemaSpec);
      } catch (error) {
        logEvent("error", "slides_export.document_unavailable", { documentId, error });
        return refuse(response, 503, "unavailable", "The document could not be loaded; retry later.");
      }
      // The same caps as the PDF downloads: nesting and text that layout and writing pay for.
      try {
        checkExportSize(doc);
      } catch (error) {
        if (error instanceof PdfExportError) return refuse(response, 413, error.code, "The document is too large to download as slides.");
        throw error;
      }
      const bytes = await exportPptx(doc, { ...(headingLevel !== null ? { headingLevel: Number(headingLevel) } : {}), ...(notesType !== null ? { notesType } : {}) });
      if (bytes.byteLength > maxOutputBytes) return refuse(response, 413, "too_large", "The deck is too large to download.");
      if (response.destroyed) return;
      response
        .writeHead(200, {
          "content-type": pptxType,
          "content-length": String(bytes.byteLength),
          "content-disposition": `attachment; filename="${documentId}.pptx"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        })
        .end(bytes);
      logEvent("info", "slides_export.sent", { documentId, actor: authorization.actor, bytes: bytes.byteLength });
    } finally {
      running--;
      held.release();
    }
  }

  return { handle };
}

/** Answers with a fixed message: nothing from the document or the failure is echoed. */
function refuse(response: ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }).end(JSON.stringify({ error: { code, message } }));
}
