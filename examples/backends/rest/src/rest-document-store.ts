// A DocumentStore over plain REST: GET to load, PUT with If-Match to save, POST to create.
// This is the part a host app ships to the browser; src/server.ts is one backend it can talk to.
import { BackendError, type DocumentStore, type Identity, type LoadedDocument } from "@molat/backend";
import type { Doc } from "@molat/engine";

export interface RestDocumentStoreOptions {
  /** Where the documents live, for example `https://api.example.com`. Requests go to `<baseUrl>/documents/...`. */
  readonly baseUrl: string;
  /** Supplies the bearer token. It is asked again once after a 401, so it can refresh. */
  readonly identity?: Pick<Identity, "token">;
  /** Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

export function createRestDocumentStore(options: RestDocumentStoreOptions): DocumentStore {
  const fetchFrom = options.fetch ?? fetch;
  const base = options.baseUrl.replace(/\/+$/, "");
  const urlOf = (documentId: string) => `${base}/documents/${encodeURIComponent(documentId)}`;

  async function request(url: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const headers = new Headers(init.headers);
      const token = await options.identity?.token?.();
      if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
      let response: Response;
      try {
        response = await fetchFrom(url, { ...init, headers });
      } catch (error) {
        throw new BackendError("offline", "the backend can't be reached", { cause: error });
      }
      // One retry with a fresh token, as Identity.token() promises.
      if (response.status === 401 && attempt === 0 && options.identity?.token) {
        await response.body?.cancel();
        continue;
      }
      return response;
    }
  }

  return {
    async load(documentId): Promise<LoadedDocument | null> {
      const response = await request(urlOf(documentId), { method: "GET" });
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      const body = await jsonOf(response);
      const { doc, version, isReadOnly } = body as { doc?: unknown; version?: unknown; isReadOnly?: unknown };
      if (!isDoc(doc) || typeof version !== "string") throw new BackendError("invalid", "the backend answered a load without a document and a version");
      return { doc, version, ...(isReadOnly === true ? { isReadOnly } : {}) };
    },

    async save(documentId, doc, baseVersion) {
      const condition: Record<string, string> = baseVersion === null ? { "if-none-match": "*" } : { "if-match": baseVersion };
      const response = await request(urlOf(documentId), {
        method: "PUT",
        headers: { "content-type": "application/json", ...condition },
        body: JSON.stringify(doc),
      });
      return { version: versionOf(await jsonOf(response)) };
    },

    async create(doc) {
      const response = await request(`${base}/documents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(doc),
      });
      const body = (await jsonOf(response)) as { documentId?: unknown };
      if (typeof body.documentId !== "string") throw new BackendError("invalid", "the backend answered a create without a documentId");
      return { documentId: body.documentId, version: versionOf(body) };
    },
  };
}

/** The JSON body of a successful response, or the BackendError its status stands for. */
async function jsonOf(response: Response): Promise<unknown> {
  if (response.ok) {
    try {
      return await response.json();
    } catch (error) {
      throw new BackendError("invalid", "the backend answered with a body that isn't JSON", { cause: error });
    }
  }
  await response.body?.cancel();
  throw errorFor(response);
}

/** The BackendError an HTTP error status stands for. */
export function errorFor(response: Pick<Response, "status" | "headers">): BackendError {
  const { status } = response;
  const message = `the backend answered ${status}`;
  if (status === 401) return new BackendError("unauthorized", message);
  if (status === 403) return new BackendError("forbidden", message);
  if (status === 404 || status === 410) return new BackendError("not-found", message);
  if (status === 409 || status === 412) return new BackendError("conflict", message);
  if (status === 413) return new BackendError("too-large", message);
  const retryAfterMs = retryAfterOf(response.headers.get("retry-after"));
  const hint = retryAfterMs === undefined ? {} : { retryAfterMs };
  if (status === 429) return new BackendError("rate-limited", message, hint);
  if (status >= 500) return new BackendError("unavailable", message, hint);
  return new BackendError("invalid", message);
}

function retryAfterOf(header: string | null): number | undefined {
  if (header === null || !/^\d{1,6}$/.test(header.trim())) return undefined;
  return Number(header.trim()) * 1000;
}

function versionOf(body: unknown): string {
  const version = (body as { version?: unknown } | null)?.version;
  if (typeof version !== "string") throw new BackendError("invalid", "the backend answered a save without a version");
  return version;
}

function isDoc(value: unknown): value is Doc {
  return typeof value === "object" && value !== null && Array.isArray((value as { blocks?: unknown }).blocks);
}
