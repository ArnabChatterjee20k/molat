// The AssetStore of a molat-server: uploads a file with `POST /assets/<documentId>` and returns the address it can be
// read at; `DELETE` on that address takes back an upload that was dropped.
import { BackendError, type AssetKind, type AssetStore, type Identity } from "@molat/backend";
import { isSafeImageUrl } from "@molat/engine";

/** molat-server's default `MOLAT_ASSETS_MAX_BYTES`. */
export const defaultMaxAssetBytes = 10 * 1024 * 1024;

/** How long an upload or a removal may take, from sending it to the server's answer. */
const defaultUploadTimeoutMs = 60_000;

export interface MolatAssetStoreOptions {
  /** Where molat-server listens, such as `https://collab.example.com` (`wss://` is read as `https://`). Not a path under it. */
  readonly url: string;
  /** Who this is. `token()` is required; the server wants edit access to the document. */
  readonly identity: Identity;
  /** The server's `MOLAT_ASSETS_MAX_BYTES`. A bigger file is refused with `too-large` before it is sent. Default 10 MiB. */
  readonly maxBytes?: number;
  /** How long one upload may take. Default 60 s. */
  readonly timeoutMs?: number;
  /** Default the global `fetch`. */
  readonly fetch?: typeof globalThis.fetch;
}

/**
 * An AssetStore over molat-server's `POST /assets/<documentId>`.
 * - `upload` resolves with an absolute http(s) address on the server's own origin, which passes `isSafeImageUrl`.
 * - Over `maxBytes`, or refused by the server for size: `too-large`. Not a PNG, JPEG, GIF, WebP or AVIF, or for a `video`
 *   or an `audio` not one a browser plays: `invalid`. A server from before uploads of other kinds refuses them the same way.
 * - The address of a `file` also asks for the name it is saved under.
 * - `remove` deletes an upload of this identity from the last hour that the document doesn't use. Any other is `forbidden`.
 * - No edit access: `forbidden`. A token the server doesn't accept is asked for again once, then `unauthorized`.
 */
export function createMolatAssetStore(options: MolatAssetStoreOptions): AssetStore {
  const { identity } = options;
  if (!identity.token) throw new TypeError("createMolatAssetStore needs identity.token(): molat-server accepts no upload without a token");
  const token = identity.token.bind(identity);
  const maxBytes = options.maxBytes ?? defaultMaxAssetBytes;
  const timeoutMs = options.timeoutMs ?? defaultUploadTimeoutMs;
  const fetchFrom = options.fetch ?? globalThis.fetch.bind(globalThis);

  /** Sends with a token, and once more with a new one when the server doesn't accept it. */
  const send = async (address: URL, request: { method: "POST"; body: Blob } | { method: "DELETE" }): Promise<Response> => {
    const attempt = async (): Promise<Response> => {
      const bearer = await tokenOf(token);
      try {
        return await fetchFrom(address, { ...request, headers: { authorization: `Bearer ${bearer}` }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      } catch (cause) {
        throw new BackendError("offline", "couldn't reach molat-server's uploads", { cause });
      }
    };
    const response = await attempt();
    if (response.status !== 401) return response;
    void response.body?.cancel();
    return attempt();
  };

  return {
    async upload(file, context) {
      if (file.size > maxBytes) throw new BackendError("too-large", `the file is over ${maxBytes} bytes`);
      const base = serverUrl(options.url);
      const kind = context.kind ?? "image";
      const address = new URL(`${assetsPath(context.documentId)}${kind === "image" ? "" : `?kind=${kind}`}`, base);
      const response = await send(address, { method: "POST", body: file });
      if (response.status !== 201) throw errorFor(response, "upload");
      const url = await readUrl(response, base);
      return { url: kind === "file" && context.name ? `${url}?name=${encodeURIComponent(context.name.replace(/\p{Cs}/gu, ""))}` : url };
    },
    async remove(url, context) {
      const base = serverUrl(options.url);
      const address = URL.canParse(url, base) ? new URL(url, base) : null;
      // The token goes only to this server, and only for a file of this document.
      if (address?.origin !== base.origin || !address.pathname.startsWith(`${assetsPath(context.documentId)}/`)) {
        throw new BackendError("invalid", "not an address of a file of this document");
      }
      const response = await send(address, { method: "DELETE" });
      if (response.status !== 204) throw errorFor(response, "removal");
    },
  };
}

const assetsPath = (documentId: string): string => `/assets/${encodeURIComponent(documentId)}`;

function serverUrl(url: string): URL {
  try {
    return new URL(url.replace(/^ws(s?):/, "http$1:"));
  } catch (cause) {
    throw new BackendError("invalid", "the molat-server url isn't a url", { cause });
  }
}

async function tokenOf(token: () => Promise<string>): Promise<string> {
  try {
    return await token();
  } catch (cause) {
    throw new BackendError("unauthorized", "identity.token() failed", { cause });
  }
}

function errorFor(response: Response, what: "upload" | "removal"): BackendError {
  void response.body?.cancel();
  const { status } = response;
  const message = `molat-server refused the ${what} (${status})`;
  if (status === 401) return new BackendError("unauthorized", message);
  if (status === 403) return new BackendError("forbidden", message);
  if (status === 404) return new BackendError("not-found", message);
  if (status === 413) return new BackendError("too-large", message);
  if (status === 429) return new BackendError("rate-limited", message, { retryAfterMs: retryAfterMs(response) });
  if (status === 400 || status === 415) return new BackendError("invalid", message);
  return new BackendError("unavailable", message, { retryAfterMs: retryAfterMs(response) });
}

function retryAfterMs(response: Response): number | undefined {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) * 1000 : undefined;
}

/** The address in the server's answer, made absolute. Anything off the server's origin or unsafe is `invalid`. */
async function readUrl(response: Response, base: URL): Promise<string> {
  let url: unknown;
  try {
    url = ((await response.json()) as { url?: unknown } | null)?.url;
  } catch (cause) {
    throw new BackendError("invalid", "molat-server's answer isn't JSON", { cause });
  }
  if (typeof url !== "string") throw new BackendError("invalid", "molat-server's answer has no url");
  let resolved: URL;
  try {
    resolved = new URL(url, base);
  } catch (cause) {
    throw new BackendError("invalid", "molat-server's answer has a url that isn't one", { cause });
  }
  if (resolved.origin !== base.origin || (resolved.protocol !== "http:" && resolved.protocol !== "https:") || !isSafeImageUrl(resolved.href)) {
    throw new BackendError("invalid", "molat-server's answer has a url off its own origin");
  }
  return resolved.href;
}
