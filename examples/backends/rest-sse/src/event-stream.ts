// Follows one Server-Sent Events stream over fetch (EventSource can't send an Authorization header), and
// reconnects after a drop with growing, jittered backoff.
import { BackendError, isBackendError } from "@molat/backend";
import { request, type Connection } from "./http.ts";
import { parseJson } from "./json.ts";

/** What the server says first on every stream. */
export interface Hello {
  /** This stream's peer, for presence. */
  readonly peerId: string;
  readonly isReadOnly: boolean;
  readonly maxUpdateBytes: number;
}

export interface StreamHandlers {
  /** The stream is (again) connected. */
  onHello(hello: Hello): void;
  onEvent(name: string, data: string): void;
  /** The stream dropped. `willRetry` is false after a refusal that retrying won't fix (signed out, no access). */
  onDown(error: BackendError, willRetry: boolean): void;
}

/** A peer id that can go in an address as it is. */
const plainPeerId = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Follows the stream at `path`, which has a query, until the returned function is called. When it reconnects it names
 * the stream it lost (`replaces`): the server may not have noticed the drop, and would still count that one.
 */
export function followEventStream(
  connection: Connection,
  path: string,
  handlers: StreamHandlers,
  maxEventBytes: number,
  silenceLimitMs = defaultSilenceLimitMs,
): () => void {
  const stop = new AbortController();
  let lostPeerId = "";
  void (async () => {
    for (let attempt = 0; !stop.signal.aborted; attempt++) {
      let error: BackendError;
      try {
        const response = await request(connection, "GET", lostPeerId === "" ? path : `${path}&replaces=${lostPeerId}`, { accept: "text/event-stream", signal: stop.signal, isStream: true });
        await readEvents(
          response,
          (name, data) => {
            if (name !== "hello") return handlers.onEvent(name, data);
            const hello = helloFrom(data);
            if (!hello) throw new BackendError("invalid", "the stream's hello is malformed");
            attempt = 0;
            lostPeerId = plainPeerId.test(hello.peerId) ? hello.peerId : "";
            handlers.onHello(hello);
          },
          maxEventBytes,
          silenceLimitMs,
        );
        error = new BackendError("offline", "the event stream ended");
      } catch (cause) {
        error = isBackendError(cause) ? cause : new BackendError("offline", "the event stream dropped", { cause });
      }
      if (stop.signal.aborted) return;
      const willRetry = error.kind === "offline" || error.kind === "unavailable" || error.kind === "rate-limited";
      handlers.onDown(error, willRetry);
      if (!willRetry) return;
      const backoff = Math.min(10_000, 250 * 2 ** Math.min(attempt, 6));
      await sleep(Math.max(error.retryAfterMs ?? 0, backoff * (0.5 + Math.random() / 2)), stop.signal);
    }
  })();
  return () => stop.abort();
}

function helloFrom(data: string): Hello | undefined {
  const value = parseJson(data) as Partial<Hello> | undefined;
  if (typeof value?.peerId !== "string" || typeof value.isReadOnly !== "boolean") return undefined;
  if (typeof value.maxUpdateBytes !== "number" || !Number.isSafeInteger(value.maxUpdateBytes) || value.maxUpdateBytes <= 0) return undefined;
  return { peerId: value.peerId, isReadOnly: value.isReadOnly, maxUpdateBytes: value.maxUpdateBytes };
}

/** The server sends at least a ping every 15 s; a stream silent for this long is dead, even if no error says so. */
export const defaultSilenceLimitMs = 45_000;

/**
 * Reads `event:` / `data:` blocks until the stream ends, or stays silent for `silenceLimitMs`. Linear in its input; a
 * line over `maxEventBytes` is refused.
 */
async function readEvents(response: Response, onEvent: (name: string, data: string) => void, maxEventBytes: number, silenceLimitMs: number): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  // One timer, set again for the rest of the wait when something was heard meanwhile: a timer per chunk costs more than reading it.
  let heardAt = performance.now();
  const checkSilence = () => {
    const leftMs = heardAt + silenceLimitMs - performance.now();
    if (leftMs > 0) watchdog = setTimeout(checkSilence, Math.ceil(leftMs));
    else void reader.cancel(new BackendError("offline", "the event stream went silent")).catch(() => {});
  };
  let watchdog = setTimeout(checkSilence, silenceLimitMs);
  const decoder = new TextDecoder();
  // The unfinished line, in the pieces it arrived in: only each new chunk is searched, so reading stays linear.
  let partial: string[] = [];
  let partialLength = 0;
  let name = "message";
  let data: string[] = [];
  let dataLength = 0;
  const tooLong = () => new BackendError("invalid", "an event on the stream is too long");

  function readLine(line: string): void {
    if (line === "") {
      if (data.length > 0) onEvent(name, data.join("\n"));
      name = "message";
      data = [];
      dataLength = 0;
    } else if (line.startsWith("event:")) name = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      const piece = line.slice(line[5] === " " ? 6 : 5);
      dataLength += piece.length + 1;
      if (dataLength > maxEventBytes) throw tooLong();
      data.push(piece);
    }
  }

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      heardAt = performance.now();
      const text = decoder.decode(value, { stream: true });
      let start = 0;
      for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
        let line = partial.join("") + text.slice(start, end);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        partial = [];
        partialLength = 0;
        start = end + 1;
        readLine(line);
      }
      if (start < text.length) {
        partial.push(text.slice(start));
        partialLength += text.length - start;
        if (partialLength > maxEventBytes) throw tooLong();
      }
    }
  } catch (cause) {
    await reader.cancel().catch(() => {});
    if (isBackendError(cause)) throw cause;
    throw new BackendError("offline", "the event stream dropped", { cause });
  } finally {
    clearTimeout(watchdog);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    signal.addEventListener("abort", wake, { once: true });
  });
}
