// zlib compression through the platform's CompressionStream, available in Node, Bun, browsers and workers.

function stream(bytes: Uint8Array, transform: CompressionStream | DecompressionStream): ReadableStreamDefaultReader<Uint8Array> {
  return new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(transform).getReader();
}

/** zlib deflate, as PDF's FlateDecode expects. */
export async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const { readable, writable } = new CompressionStream("deflate");
  const writer = writable.getWriter();
  const written = Promise.all([writer.write(bytes as Uint8Array<ArrayBuffer>), writer.close()]);
  const [chunks] = await Promise.all([readAll(readable.getReader()), written]);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return chunks;
    chunks.push(value);
  }
}

/**
 * zlib inflate into a buffer of `maxOutput` bytes, returned trimmed to what was written.
 * Null as soon as the output would pass `maxOutput`, so a small bomb can't expand without limit. Throws on corrupt data.
 */
export async function inflate(bytes: Uint8Array, maxOutput: number): Promise<Uint8Array | null> {
  const reader = stream(bytes, new DecompressionStream("deflate"));
  // The buffer grows by doubling as output arrives, so a file that only claims a large size costs little.
  let out = new Uint8Array(Math.min(maxOutput, Math.max(1 << 16, bytes.length * 4)));
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out.subarray(0, length);
    if (length + value.length > maxOutput) {
      await reader.cancel();
      return null;
    }
    if (length + value.length > out.length) {
      const grown = new Uint8Array(Math.min(maxOutput, Math.max(out.length * 2, length + value.length)));
      grown.set(out.subarray(0, length));
      out = grown;
    }
    out.set(value, length);
    length += value.length;
  }
}
