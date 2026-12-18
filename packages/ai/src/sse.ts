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

/** The most provider text one error message carries. Cut only after the secrets are masked. */
export const maxErrorTextChars = 500;

/** Replaces every occurrence of a secret with a mask, so provider error text is safe to show or log. */
export function redact(text: string, secrets: string | undefined | ReadonlyArray<string | undefined>): string {
  const list = typeof secrets === "string" || secrets === undefined ? [secrets] : secrets;
  // Longest first, so a secret that contains another is masked whole.
  const found = list.filter((secret): secret is string => !!secret).sort((a, b) => b.length - a.length);
  return found.reduce((masked, secret) => masked.split(secret).join("[redacted]"), text);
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
      message: redact(`request failed: ${error instanceof Error ? error.message : String(error)}`, options.apiKey),
    });
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new ModelProviderError({
      code: codeForStatus(response.status),
      provider: options.provider,
      status: response.status,
      message: `HTTP ${response.status}: ${redact(errorMessageFrom(text), options.apiKey).slice(0, maxErrorTextChars)}`,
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
export async function* guardAbort<T>(events: AsyncIterable<T>, signal: AbortSignal | undefined, provider: string, secrets: string | undefined | ReadonlyArray<string | undefined>): AsyncGenerator<T> {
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
      message: redact(`stream failed: ${error instanceof Error ? error.message : String(error)}`, secrets),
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
