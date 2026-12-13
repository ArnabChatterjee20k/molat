// The @molat/backend DocumentStore over plain REST: load with GET, save with PUT and a version precondition.
import { BackendError, type DocumentStore, type LoadedDocument } from "@molat/backend";
import type { Doc } from "@molat/engine";
import { isDocShaped, parseJson } from "./json.ts";

export interface RestDocumentStoreOptions {
  /** Where the API lives, without a trailing slash, for example `https://api.example.com/molat`. */
  readonly baseUrl: string;
  /** The signed-in user's credential (`Identity.token`). Called before every request, and once more after a 401. */
  readonly token?: () => Promise<string>;
  /** Default: the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** How long one request may take before it counts as `offline`. Default 10 s. */
  readonly timeoutMs?: number;
  /** Largest document sent or accepted, as UTF-8 JSON. Default 1 MiB, the server's default. */
  readonly maxDocumentBytes?: number;
}

const encoder = new TextEncoder();

/** A `DocumentStore` for a backend that speaks the REST shape in `server.ts`. */
export function createRestDocumentStore(options: RestDocumentStoreOptions): DocumentStore {
  const fetchFrom = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxDocumentBytes = options.maxDocumentBytes ?? 1024 * 1024;

  async function request(method: string, path: string, init: { body?: string; headers?: Record<string, string> } = {}): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      const headers: Record<string, string> = { Accept: "application/json", ...init.headers };
      if (init.body !== undefined) headers["Content-Type"] = "application/json";
      if (options.token) headers.Authorization = `Bearer ${await tokenFrom(options.token)}`;
      let response: Response;
      try {
        response = await fetchFrom(`${options.baseUrl}${path}`, { method, headers, body: init.body, signal: AbortSignal.timeout(timeoutMs) });
      } catch (cause) {
        throw new BackendError("offline", `${method} ${path} didn't reach the backend`, { cause });
      }
      // One retry with a fresh token, as Identity.token promises; a second 401 stops.
      if (response.status === 401 && attempt === 1 && options.token) {
        await response.body?.cancel();
        continue;
      }
      return response;
    }
  }

  function bodyOf(doc: Doc): string {
    const body = JSON.stringify(doc);
    if (encoder.encode(body).length > maxDocumentBytes) throw new BackendError("too-large", `the document is over ${maxDocumentBytes} bytes`);
    return body;
  }

  return {
    async load(documentId) {
      const response = await request("GET", `/documents/${encodeURIComponent(documentId)}`);
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      const body = await jsonFrom(response, maxDocumentBytes + 1024);
      const { doc, version, isReadOnly } = (body ?? {}) as { doc?: unknown; version?: unknown; isReadOnly?: unknown };
      if (!isDocShaped(doc) || typeof version !== "string") throw new BackendError("invalid", "the backend sent a malformed document");
      const loaded: LoadedDocument = { doc: doc as unknown as Doc, version, isReadOnly: isReadOnly === true };
      return loaded;
    },

    async save(documentId, doc, baseVersion) {
      const precondition: Record<string, string> = baseVersion === null ? { "If-None-Match": "*" } : { "If-Match": `"${baseVersion}"` };
      const response = await request("PUT", `/documents/${encodeURIComponent(documentId)}`, { body: bodyOf(doc), headers: precondition });
      return { version: versionFrom(await jsonFrom(response, 4096)) };
    },

    async create(doc) {
      const response = await request("POST", "/documents", { body: bodyOf(doc) });
      const body = await jsonFrom(response, 4096);
      const documentId = (body as { documentId?: unknown } | undefined)?.documentId;
      if (typeof documentId !== "string" || documentId === "") throw new BackendError("invalid", "the backend sent no document id");
      return { documentId, version: versionFrom(body) };
    },
  };
}

async function tokenFrom(token: () => Promise<string>): Promise<string> {
  try {
    return await token();
  } catch (cause) {
    throw new BackendError("unauthorized", "no credential for the backend", { cause });
  }
}

function versionFrom(body: unknown): string {
  const version = (body as { version?: unknown } | undefined)?.version;
  if (typeof version !== "string" || version === "") throw new BackendError("invalid", "the backend sent no version");
  return version;
}

/** The JSON body of a successful response, read up to `maxBytes`; a refusal becomes its `BackendError`. */
async function jsonFrom(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    throw errorFor(response);
  }
  const value = parseJson(await textFrom(response, maxBytes));
  if (value === undefined) throw new BackendError("invalid", "the backend sent malformed JSON");
  return value;
}

async function textFrom(response: Response, maxBytes: number): Promise<string> {
  if (Number(response.headers.get("Content-Length")) > maxBytes) {
    await response.body?.cancel();
    throw new BackendError("too-large", `the response is over ${maxBytes} bytes`);
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new BackendError("too-large", `the response is over ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (cause) {
    if (cause instanceof BackendError) throw cause;
    throw new BackendError("offline", "the response was cut off", { cause });
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

/** The editor's error for an HTTP refusal. */
export function errorFor(response: Response): BackendError {
  const { status } = response;
  const what = `the backend answered ${status}`;
  if (status === 401) return new BackendError("unauthorized", what);
  if (status === 403) return new BackendError("forbidden", what);
  if (status === 404 || status === 410) return new BackendError("not-found", what);
  if (status === 409 || status === 412) return new BackendError("conflict", what);
  if (status === 413) return new BackendError("too-large", what);
  if (status === 429) return new BackendError("rate-limited", what, { retryAfterMs: retryAfterMs(response) });
  if (status >= 500) return new BackendError("unavailable", what, { retryAfterMs: retryAfterMs(response) });
  return new BackendError("invalid", what);
}

/** `Retry-After` in milliseconds, from either its seconds or its date form. */
function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("Retry-After");
  if (header === null) return undefined;
  if (/^\d{1,9}$/.test(header.trim())) return Number(header.trim()) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}
