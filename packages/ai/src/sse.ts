import { codeForStatus, ModelProviderError } from "./errors.ts";

export type ServerSentEvent = { event: string; data: string };

/** Parses a server-sent event stream (WHATWG HTML §9.2.6): `event:`, multi-line `data:`, comments, any line ending. */
export async function* readServerSentEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ServerSentEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  let skipLeadingLineFeed = false;

  function* takeLines(final: boolean): Generator<ServerSentEvent> {
    let start = 0;
    for (let i = 0; i < buffer.length; i++) {
      const ch = buffer[i];
      if (ch === "\n" && skipLeadingLineFeed && i === start) {
        skipLeadingLineFeed = false;
        start = i + 1;
        continue;
      }
      skipLeadingLineFeed = false;
      if (ch !== "\n" && ch !== "\r") continue;
      // A trailing \r may be the first half of \r\n split across chunks.
      if (ch === "\r") skipLeadingLineFeed = true;
      const dispatched = handleLine(buffer.slice(start, i));
      if (dispatched) yield dispatched;
      start = i + 1;
    }
    buffer = buffer.slice(start);
    if (final) {
      if (buffer.length > 0) {
        const dispatched = handleLine(buffer);
        if (dispatched) yield dispatched;
        buffer = "";
      }
      // Lenient: dispatch an event the server did not close with a blank line.
      const dispatched = handleLine("");
      if (dispatched) yield dispatched;
    }
  }

  function handleLine(line: string): ServerSentEvent | undefined {
    if (line === "") {
      if (data.length === 0) {
        event = "";
        return undefined;
      }
      const dispatched = { event: event || "message", data: data.join("\n") };
      event = "";
      data = [];
      return dispatched;
    }
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    return undefined;
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        yield* takeLines(true);
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      yield* takeLines(false);
    }
  } finally {
    // Runs when the consumer stops early too, so the connection is released.
    await reader.cancel().catch(() => {});
  }
}

/** The most of a failed response's body that is read, in bytes. */
const maxErrorBodyBytes = 8 * 1024;
/** The most provider text one error message carries. */
const maxErrorTextChars = 500;

/** Provider text for an error message: masked first and then cut, so no part of a secret is left at the cut. */
export function errorText(text: string, scrub: (text: string) => string): string {
  // Not half of an emoji at the cut.
  return scrub(text).slice(0, maxErrorTextChars).replace(/[\uD800-\uDBFF]$/, "");
}

/** A field of a provider's error as text. Providers send objects where a text is documented; those are shown as JSON. */
export function errorField(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    // Nested too deep to write out.
    return fallback;
  }
}

/**
 * Reads the start of a failed response's body as text and cancels the rest. A body that was cut or broke off
 * can end inside a secret, which `redact` would not recognize, so that piece is removed here.
 */
export async function readErrorBody(response: Response, secrets: Secrets): Promise<string> {
  const { text, isWhole } = await readCapped(response, maxErrorBodyBytes);
  // Whole secrets are masked first: one can end with the characters it starts with.
  return isWhole ? text : withoutSplitSecret(redact(text, secrets), secrets);
}

/** Removes the longest end of the text that is the start of a secret. */
function withoutSplitSecret(text: string, secrets: Secrets): string {
  let split = 0;
  for (const secret of secretsIn(secrets)) {
    for (let length = Math.min(secret.length - 1, text.length); length > split; length--) {
      if (text.endsWith(secret.slice(0, length))) split = length;
    }
  }
  return text.slice(0, text.length - split);
}

/** Reads at most `limit` bytes of a body as text and cancels the rest. `isWhole` when the body ended before that. */
async function readCapped(response: Response, limit: number): Promise<{ text: string; isWhole: boolean }> {
  if (!response.body) return { text: "", isWhole: true };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let isWhole = false;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) {
        isWhole = true;
        break;
      }
      chunks.push(value.subarray(0, limit - size));
      size += chunks.at(-1)!.length;
    }
  } catch {
    // Use what arrived.
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { text: new TextDecoder().decode(bytes), isWhole };
}

type Secrets = string | undefined | ReadonlyArray<string | undefined>;

/** Longest first, so a secret that contains another is masked whole. */
function secretsIn(secrets: Secrets): string[] {
  const list = typeof secrets === "string" || secrets === undefined ? [secrets] : secrets;
  return list.filter((secret): secret is string => !!secret).sort((a, b) => b.length - a.length);
}

/** Replaces every occurrence of a secret with a mask, so provider error text is safe to show or log. */
export function redact(text: string, secrets: Secrets): string {
  return secretsIn(secrets).reduce((masked, secret) => masked.split(secret).join("[redacted]"), text);
}

/**
 * POSTs a JSON body and returns the response's event stream.
 * Non-2xx responses throw `ModelProviderError`; an aborted signal throws its reason.
 */
export async function postForEvents(options: {
  provider: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  apiKey: string | undefined;
  signal: AbortSignal | undefined;
  fetch: typeof fetch | undefined;
}): Promise<AsyncGenerator<ServerSentEvent>> {
  const scrub = (text: string): string => redact(text, options.apiKey);
  const doFetch = options.fetch ?? globalThis.fetch;
  options.signal?.throwIfAborted();
  let response: Response;
  try {
    response = await doFetch(options.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream", ...options.headers },
      body: JSON.stringify(options.body),
      signal: options.signal ?? null,
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    throw new ModelProviderError({
      code: "stream_interrupted",
      provider: options.provider,
      message: errorText(`request failed: ${error instanceof Error ? error.message : String(error)}`, scrub),
    });
  }
  if (!response.ok) {
    const text = await readErrorBody(response, options.apiKey);
    throw new ModelProviderError({
      code: codeForStatus(response.status),
      provider: options.provider,
      status: response.status,
      message: `HTTP ${response.status}: ${errorText(errorMessageFrom(text), scrub)}`,
    });
  }
  if (!response.body) {
    throw new ModelProviderError({ code: "stream_interrupted", provider: options.provider, message: "empty response body" });
  }
  return readServerSentEvents(response.body);
}

/** Reads the provider's error message out of a JSON error body, or the whole of a non-JSON one. Not cut: mask first, then cut. */
export function errorMessageFrom(text: string): string {
  try {
    const parsed = JSON.parse(text) as unknown;
    const candidate = Array.isArray(parsed) ? parsed[0] : parsed;
    const error = (candidate as { error?: unknown } | null)?.error;
    if (typeof error === "string") return error;
    const message = (error as { message?: unknown } | undefined)?.message;
    if (typeof message === "string") return message;
  } catch {
    // Not JSON.
  }
  return text || "no error body";
}

/** Wraps a stream body read so an abort surfaces as the signal's reason, not a generic stream error. */
export async function* guardAbort<T>(events: AsyncIterable<T>, signal: AbortSignal | undefined, provider: string, secrets: Secrets): AsyncGenerator<T> {
  try {
    for await (const event of events) {
      signal?.throwIfAborted();
      yield event;
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ModelProviderError) throw error;
    throw new ModelProviderError({
      code: "stream_interrupted",
      provider,
      message: errorText(`stream failed: ${error instanceof Error ? error.message : String(error)}`, (text) => redact(text, secrets)),
    });
  }
}

export function parseJson(data: string, provider: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    throw new ModelProviderError({ code: "stream_error", provider, message: "malformed JSON in stream event" });
  }
}
