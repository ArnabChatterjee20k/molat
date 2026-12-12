// zlib compression through the platform's CompressionStream, available in Node, Bun, browsers and workers.

function stream(bytes: Uint8Array, transform: CompressionStream | DecompressionStream): ReadableStreamDefaultReader<Uint8Array> {
  return new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(transform).getReader();
}

/** zlib deflate, as PDF's FlateDecode expects. */
export async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
}

/**
 * zlib inflate into a buffer of `maxOutput` bytes, returned trimmed to what was written.
 * Null as soon as the output would pass `maxOutput`, so a small bomb can't expand without limit. Throws on corrupt data.
 */
export async function inflate(bytes: Uint8Array, maxOutput: number): Promise<Uint8Array | null> {
  const reader = stream(bytes, new DecompressionStream("deflate"));
  const out = new Uint8Array(maxOutput);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out.subarray(0, length);
    if (length + value.length > maxOutput) {
      await reader.cancel();
      return null;
    }
    out.set(value, length);
    length += value.length;
  }
}
