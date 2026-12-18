// Decoder for `application/vnd.amazon.eventstream`, the binary framing Bedrock streams use.
//
// A message is: total length (4 bytes, big endian), headers length (4), CRC-32 of those 8 bytes (4),
// headers, payload, CRC-32 of everything before it (4). Each header is: name length (1), name,
// value type (1), value. Work is linear in the input and memory is one message at a time.

import { ModelProviderError } from "./errors.ts";

/** The most one message may occupy, prelude and CRCs included. Bedrock's events are far smaller. */
export const maxEventStreamMessageBytes = 1024 * 1024;
/** The most a whole stream may carry before it is cut off. */
export const maxEventStreamBytes = 64 * 1024 * 1024;
const maxHeaders = 32;
const preludeBytes = 12;
const minMessageBytes = preludeBytes + 4;

export type EventStreamMessage = {
  /** String headers only, such as `:message-type` and `:event-type`. Other header types are skipped. */
  headers: ReadonlyMap<string, string>;
  payload: Uint8Array;
};

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE 802.3) of `bytes[start, end)`. */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = (crcTable[(crc ^ bytes[i]!) & 0xff]!) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function malformed(provider: string, reason: string): ModelProviderError {
  return new ModelProviderError({ code: "stream_error", provider, message: `malformed event stream: ${reason}` });
}

/**
 * Reads messages from a response body. Throws `ModelProviderError` (`stream_error`) on a frame
 * that is too large, truncated, fails its CRC or has bad headers, and `stream_interrupted` when
 * the body ends inside a message. Cancels the body when the consumer stops early.
 */
export async function* readEventStream(body: ReadableStream<Uint8Array>, provider: string): AsyncGenerator<EventStreamMessage> {
  const reader = body.getReader();
  const prelude = new Uint8Array(preludeBytes);
  let preludeFilled = 0;
  let frame: Uint8Array | undefined;
  let frameFilled = 0;
  let streamBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        if (preludeFilled > 0 || frame) {
          throw new ModelProviderError({ code: "stream_interrupted", provider, message: "stream ended inside an event stream message" });
        }
        return;
      }
      streamBytes += value.length;
      if (streamBytes > maxEventStreamBytes) throw malformed(provider, "stream is larger than the allowed size");

      let offset = 0;
      while (offset < value.length) {
        if (!frame) {
          const take = Math.min(preludeBytes - preludeFilled, value.length - offset);
          prelude.set(value.subarray(offset, offset + take), preludeFilled);
          preludeFilled += take;
          offset += take;
          if (preludeFilled < preludeBytes) break;
          const totalLength = checkPrelude(prelude, provider);
          frame = new Uint8Array(totalLength);
          frame.set(prelude);
          frameFilled = preludeBytes;
          preludeFilled = 0;
        }
        const take = Math.min(frame.length - frameFilled, value.length - offset);
        frame.set(value.subarray(offset, offset + take), frameFilled);
        frameFilled += take;
        offset += take;
        if (frameFilled === frame.length) {
          const complete = frame;
          frame = undefined;
          frameFilled = 0;
          yield decodeMessage(complete, provider);
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Checks the prelude and returns the message's total length. */
function checkPrelude(prelude: Uint8Array, provider: string): number {
  const view = new DataView(prelude.buffer, prelude.byteOffset, prelude.byteLength);
  const totalLength = view.getUint32(0);
  const headersLength = view.getUint32(4);
  if (crc32(prelude, 0, 8) !== view.getUint32(8)) throw malformed(provider, "prelude checksum mismatch");
  if (totalLength < minMessageBytes || totalLength > maxEventStreamMessageBytes) {
    throw malformed(provider, "message length out of range");
  }
  if (headersLength > totalLength - minMessageBytes) throw malformed(provider, "headers longer than the message");
  return totalLength;
}

function decodeMessage(frame: Uint8Array, provider: string): EventStreamMessage {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (crc32(frame, 0, frame.length - 4) !== view.getUint32(frame.length - 4)) {
    throw malformed(provider, "message checksum mismatch");
  }
  const headersEnd = preludeBytes + view.getUint32(4);
  const headers = new Map<string, string>();
  const text = new TextDecoder("utf-8", { fatal: true });
  let pos = preludeBytes;
  let count = 0;

  const need = (bytes: number) => {
    if (pos + bytes > headersEnd) throw malformed(provider, "header runs past the headers section");
  };

  try {
    while (pos < headersEnd) {
      if (++count > maxHeaders) throw malformed(provider, "too many headers");
      need(1);
      const nameLength = frame[pos++]!;
      need(nameLength + 1);
      const name = text.decode(frame.subarray(pos, pos + nameLength));
      pos += nameLength;
      const type = frame[pos++]!;
      switch (type) {
        case 0: // true
        case 1: // false
          break;
        case 2: // byte
          need(1);
          pos += 1;
          break;
        case 3: // short
          need(2);
          pos += 2;
          break;
        case 4: // integer
          need(4);
          pos += 4;
          break;
        case 5: // long
        case 8: // timestamp
          need(8);
          pos += 8;
          break;
        case 9: // uuid
          need(16);
          pos += 16;
          break;
        case 6: // byte array
        case 7: {
          // string
          need(2);
          const length = view.getUint16(pos);
          pos += 2;
          need(length);
          if (type === 7) headers.set(name, text.decode(frame.subarray(pos, pos + length)));
          pos += length;
          break;
        }
        default:
          throw malformed(provider, "unknown header value type");
      }
    }
  } catch (error) {
    if (error instanceof ModelProviderError) throw error;
    throw malformed(provider, "header text is not valid UTF-8");
  }
  return { headers, payload: frame.subarray(headersEnd, frame.length - 4) };
}
