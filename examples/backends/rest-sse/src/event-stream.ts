// Reads a Server-Sent Events stream from a fetch response body. fetch, not EventSource, so the token can go in the
// Authorization header instead of the URL.

export interface ServerEvent {
  readonly event: string;
  readonly data: string;
}

/**
 * Calls `onEvent` for each event in `body` until it ends. An event longer than `maxEventChars` ends the stream with an
 * error, so a hostile or broken server can't make the client buffer without bound. Each character is looked at once.
 */
export async function readEvents(body: ReadableStream<Uint8Array>, onEvent: (event: ServerEvent) => void, maxEventChars: number): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  /** The start of a line whose end hasn't arrived yet, in pieces. */
  let partial: string[] = [];
  let event = "message";
  let data: string[] = [];
  /** Characters read since the last event ended. */
  let eventChars = 0;

  function take(line: string): void {
    if (line === "") {
      if (data.length > 0) onEvent({ event, data: data.join("\n") });
      event = "message";
      data = [];
      eventChars = 0;
    } else if (line.startsWith("event:")) {
      event = line.slice(6).trimStart();
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    }
    // Comments (": heartbeat") and other fields are ignored.
  }

  for (;;) {
    const { done, value } = await reader.read();
    const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
    let start = 0;
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", start)) {
      eventChars += end + 1 - start;
      partial.push(text.slice(start, end));
      const line = partial.join("");
      partial = [];
      start = end + 1;
      take(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
    if (start < text.length) {
      partial.push(text.slice(start));
      eventChars += text.length - start;
    }
    if (eventChars > maxEventChars) {
      await reader.cancel();
      throw new Error("an event is over the size limit");
    }
    if (done) return;
  }
}
