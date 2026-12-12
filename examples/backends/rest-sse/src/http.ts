// One request to the backend, as the channels make it: a bearer token, a deadline, and refusals as BackendErrors.
import { BackendError } from "@molat/backend";
import { parseJson } from "./json.ts";

export interface Connection {
  /** Where the API lives, without a trailing slash. */
  readonly baseUrl: string;
  /** The signed-in user's credential (`Identity.token`). Called before every request, and once more after a 401. */
  readonly token?: () => Promise<string>;
  readonly fetch?: typeof fetch;
  /** How long one request may take before it counts as `offline`. Default 10 s. */
  readonly timeoutMs?: number;
}

/**
 * Sends one request and returns the response once it isn't a refusal. A 401 is retried once with a fresh token.
 * `signal` ends it early (the channel closed), which rejects with `offline`.
 */
export async function request(
  connection: Connection,
  method: string,
  path: string,
  init: {
    body?: BodyInit;
    contentType?: string;
    accept?: string;
    signal?: AbortSignal;
    isStream?: boolean;
    /** What a refusal means for this request, where it differs from `errorFor`. */
    refusal?: (response: Response) => BackendError | undefined;
  } = {},
): Promise<Response> {
  const fetchFrom = connection.fetch ?? globalThis.fetch.bind(globalThis);
  for (let attempt = 1; ; attempt++) {
    const headers: Record<string, string> = { Accept: init.accept ?? "application/json" };
    if (init.contentType) headers["Content-Type"] = init.contentType;
    if (connection.token) headers.Authorization = `Bearer ${await tokenFrom(connection.token)}`;
    // The deadline covers the whole exchange, body included, except for an event stream, which only has to start in time.
    const timeoutMs = connection.timeoutMs ?? 10_000;
    const streamStart = init.isStream ? new AbortController() : undefined;
    const timer = streamStart && setTimeout(() => streamStart.abort(new DOMException("the backend took too long", "TimeoutError")), timeoutMs);
    const deadline = streamStart?.signal ?? AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([deadline, init.signal]) : deadline;
    let response: Response;
    try {
      response = await fetchFrom(`${connection.baseUrl}${path}`, { method, headers, body: init.body, signal });
    } catch (cause) {
      throw new BackendError("offline", `${method} ${path} didn't reach the backend`, { cause });
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 401 && attempt === 1 && connection.token) {
      await response.body?.cancel();
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw init.refusal?.(response) ?? errorFor(response);
    }
    return response;
  }
}

async function tokenFrom(token: () => Promise<string>): Promise<string> {
  try {
    return await token();
  } catch (cause) {
    throw new BackendError("unauthorized", "no credential for the backend", { cause });
  }
}

/** The JSON body, read up to `maxBytes`. */
export async function jsonOf(response: Response, maxBytes: number): Promise<unknown> {
  const value = parseJson(await textOf(response, maxBytes));
  if (value === undefined) throw new BackendError("invalid", "the backend sent malformed JSON");
  return value;
}

/** The body as text, read up to `maxBytes`: a longer one is `too-large`, before it is all in memory. */
async function textOf(response: Response, maxBytes: number): Promise<string> {
  const tooLarge = () => new BackendError("too-large", `the response is over ${maxBytes} bytes`);
  if (Number(response.headers.get("Content-Length")) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (cause) {
    if (cause instanceof BackendError) throw cause;
    throw new BackendError("offline", "the response was cut off", { cause });
  }
}

/** The editor's error for an HTTP refusal. A 400 is how the server refuses a cursor it didn't issue: `invalid`. */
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

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("Retry-After")?.trim();
  if (header === undefined) return undefined;
  if (/^\d{1,9}$/.test(header)) return Number(header) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}
