// Slide downloads: `GET /export/<documentId>/slides.pptx` writes the live document as a PowerPoint deck, one
// slide per heading at the split level or horizontal rule, the same split as the presentation element.
import type { IncomingMessage, ServerResponse } from "node:http";
import * as Y from "yjs";
import type { Authorization, Authorize } from "./auth.ts";
import { TokenBucket, type Rate } from "./limits.ts";
import { logEvent } from "./log.ts";
import type { Room } from "./room.ts";
import { createSlidesWriter, SlidesWriteError, type SlidesOptions, type SlidesWriteFailure, type SlidesWriter, type SlidesWriterLimits } from "./slides-writer.ts";

export interface SlidesExportOptions extends SlidesWriterLimits {
  /** Downloads one actor may make, across documents. Past it: HTTP 429. Default 1 a second, 10 at once. */
  rate?: Rate;
  /** Fetches the files that charts keep their data in, from public addresses, so those charts are drawn. Default false: they are written as their title. */
  hasChartFiles?: boolean;
  /** What writes the decks. Default: `createSlidesWriter` with the limits above. */
  writer?: SlidesWriter;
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
  /** `gone` aborts when the client goes away before the answer is written. */
  handle(request: IncomingMessage, response: ServerResponse, documentId: string, gone: AbortSignal): Promise<void>;
  /** Ends every download being written or waiting, and resolves once each has its answer: the server is shutting down. */
  close(): Promise<void>;
}

/** Where the route lives. */
export const slidesExportPath = /^\/export\/([^/]+)\/slides\.pptx$/;
export const defaultSlidesExportRate: Rate = { perSecond: 1, burst: 10 };
/** Longest request URL read; the only input is the path and two short options. */
const maxUrlLength = 2048;
const pptxType = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const notesTypePattern = /^[A-Za-z0-9_-]{1,100}$/;

/** What a caller is told when no deck was written. */
const failureAnswers: Record<Exclude<SlidesWriteFailure, "cancelled">, { status: number; code: string; message: string; headers?: Record<string, string> }> = {
  too_large: { status: 413, code: "too_large", message: "The document is too large to download as slides." },
  too_deep: { status: 413, code: "too_deep", message: "The document is too large to download as slides." },
  output_too_large: { status: 413, code: "too_large", message: "The deck is too large to download." },
  too_slow: { status: 413, code: "too_large", message: "The document takes too long to write as slides." },
  stalled: { status: 503, code: "unavailable", message: "The document could not be loaded; retry later." },
  out_of_memory: { status: 413, code: "too_large", message: "The document takes too much memory to write as slides." },
  crashed: { status: 500, code: "internal_error", message: "The slides could not be written." },
  busy: { status: 503, code: "unavailable", message: "The server is busy; retry later.", headers: { "retry-after": "1" } },
  closed: { status: 503, code: "unavailable", message: "The server is shutting down." },
};
/** Failures an operator should see: the rest are the caller's document or timing. */
const loggedFailures: ReadonlySet<SlidesWriteFailure> = new Set(["too_slow", "stalled", "out_of_memory", "crashed"]);

export function createSlidesExportRoute(options: SlidesExportRouteOptions): SlidesExportRoute {
  const writer = options.writer ?? createSlidesWriter(options);
  const rate = options.rate ?? defaultSlidesExportRate;
  /** Downloads past their checks: being written, or waiting for their turn. */
  const downloads = new Set<Promise<void>>();
  /** Per actor; an entry goes once its bucket is full again, which gives nobody extra tokens. */
  const buckets = new Map<string, TokenBucket>();

  const takeDownload = (actor: string): boolean => {
    if (buckets.size > 1000) for (const [key, bucket] of buckets) if (bucket.isFull()) buckets.delete(key);
    let bucket = buckets.get(actor);
    if (!bucket) buckets.set(actor, (bucket = new TokenBucket(rate)));
    return bucket.take(1);
  };

  async function handle(request: IncomingMessage, response: ServerResponse, documentId: string, gone: AbortSignal): Promise<void> {
    if (request.method !== "GET") return refuse(response, 405, "invalid_request", "Use GET.", { allow: "GET" });
    if ((request.url ?? "").length > maxUrlLength) return refuse(response, 414, "invalid_request", `The URL is longer than ${maxUrlLength} characters.`);
    // A download takes no body: one that comes with a body is refused before any of it is read.
    const length = request.headers["content-length"];
    if ((length !== undefined && length !== "0") || request.headers["transfer-encoding"] !== undefined) {
      return refuse(response, 413, "invalid_request", "A download takes no request body.", { connection: "close" });
    }
    if (!options.isDocumentId(documentId)) return void response.writeHead(404).end();
    const given = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    const authorization = given === undefined ? null : await currentAuthorization(given, documentId);
    if (given === undefined || !authorization) return refuseUnauthorized(response);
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
    const slidesOptions = { ...(options.hasChartFiles ? { hasChartFiles: true } : {}), ...(headingLevel !== null ? { headingLevel: Number(headingLevel) } : {}), ...(notesType !== null ? { notesType } : {}) };
    // Waiting and writing take a while, so access is checked again before the document is read and before it is sent.
    const confirmAccess = async () => {
      if ((await currentAuthorization(given, documentId))?.actor !== authorization.actor) throw new AccessEnded();
    };
    const sent = sendDeck(response, documentId, authorization.actor, slidesOptions, gone, confirmAccess);
    downloads.add(sent);
    await sent.finally(() => downloads.delete(sent));
  }

  /** What the token grants now; null when it is refused or has expired. */
  async function currentAuthorization(given: string, documentId: string): Promise<Authorization | null> {
    const authorization = await options.authorize(given, documentId);
    return authorization?.expiresAt !== undefined && Date.now() >= authorization.expiresAt ? null : authorization;
  }

  async function sendDeck(response: ServerResponse, documentId: string, actor: string, slidesOptions: SlidesOptions, gone: AbortSignal, confirmAccess: () => Promise<void>): Promise<void> {
    const readDocument = async () => {
      await confirmAccess();
      return readState(documentId);
    };
    let bytes: Uint8Array;
    try {
      bytes = await writer.write(readDocument, slidesOptions, gone, confirmAccess);
    } catch (error) {
      if (error instanceof AccessEnded) return refuseUnauthorized(response);
      if (error instanceof DocumentUnavailable) {
        logEvent("error", "slides_export.document_unavailable", { documentId, error: error.cause });
        return refuse(response, 503, "unavailable", "The document could not be loaded; retry later.");
      }
      if (!(error instanceof SlidesWriteError)) throw error;
      if (error.code === "cancelled") return;
      if (loggedFailures.has(error.code)) logEvent("error", "slides_export.not_written", { documentId, actor, reason: error.code, error });
      const { status, code, message, headers } = failureAnswers[error.code];
      return refuse(response, status, code, message, headers);
    }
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
    logEvent("info", "slides_export.sent", { documentId, actor, bytes: bytes.byteLength });
  }

  /** The live document, encoded. Its room is held only while it is read. */
  async function readState(documentId: string): Promise<Uint8Array> {
    const held = options.openRoom(documentId);
    if (!held) throw new SlidesWriteError("closed");
    try {
      return Y.encodeStateAsUpdate((await held.room).doc);
    } catch (error) {
      throw new DocumentUnavailable("document unavailable", { cause: error });
    } finally {
      held.release();
    }
  }

  async function close(): Promise<void> {
    writer.close();
    await Promise.allSettled(downloads);
  }

  return { handle, close };
}

class DocumentUnavailable extends Error {}
/** The caller's token no longer grants access to the document. */
class AccessEnded extends Error {}

function refuseUnauthorized(response: ServerResponse): void {
  refuse(response, 401, "unauthorized", "A valid bearer token for this document is required.", { "www-authenticate": "Bearer" });
}

/** Answers with a fixed message: nothing from the document or the failure is echoed. */
function refuse(response: ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }).end(JSON.stringify({ error: { code, message } }));
}
