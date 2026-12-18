// Builds Amazon event stream messages by hand, with its own bitwise CRC-32, for tests.

export function referenceCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export type RawHeader = { name: string; type: number; value: Uint8Array };

export function stringHeader(name: string, value: string): RawHeader {
  const text = new TextEncoder().encode(value);
  const bytes = new Uint8Array(2 + text.length);
  new DataView(bytes.buffer).setUint16(0, text.length);
  bytes.set(text, 2);
  return { name, type: 7, value: bytes };
}

export function frameFrom(headers: RawHeader[], payload: Uint8Array, tamper: { preludeCrc?: boolean; messageCrc?: boolean } = {}): Uint8Array {
  const encoder = new TextEncoder();
  const headerBytes: number[] = [];
  for (const header of headers) {
    const name = encoder.encode(header.name);
    headerBytes.push(name.length, ...name, header.type, ...header.value);
  }
  const total = 12 + headerBytes.length + payload.length + 4;
  const frame = new Uint8Array(total);
  const view = new DataView(frame.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, referenceCrc32(frame.subarray(0, 8)) ^ (tamper.preludeCrc ? 1 : 0));
  frame.set(headerBytes, 12);
  frame.set(payload, 12 + headerBytes.length);
  view.setUint32(total - 4, referenceCrc32(frame.subarray(0, total - 4)) ^ (tamper.messageCrc ? 1 : 0));
  return frame;
}

/** A message with string headers and a JSON (or raw) payload. */
export function message(headers: Record<string, string>, payload: unknown, tamper?: { preludeCrc?: boolean; messageCrc?: boolean }): Uint8Array {
  const body = typeof payload === "string" || payload instanceof Uint8Array ? payload : JSON.stringify(payload);
  return frameFrom(
    Object.entries(headers).map(([name, value]) => stringHeader(name, value)),
    typeof body === "string" ? new TextEncoder().encode(body) : body,
    tamper,
  );
}

/** A ConverseStream event message. */
export function converseEvent(eventType: string, payload: unknown): Uint8Array {
  return message({ ":message-type": "event", ":event-type": eventType, ":content-type": "application/json" }, payload);
}

export function exceptionFrame(exceptionType: string, payload: unknown): Uint8Array {
  return message({ ":message-type": "exception", ":exception-type": exceptionType, ":content-type": "application/json" }, payload);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

export function bodyOf(bytes: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
}
