// zlib compression through the platform's CompressionStream, available in Node, Bun, browsers and workers.

async function pipe(bytes: Uint8Array, transform: CompressionStream | DecompressionStream, maxOutput = Infinity): Promise<Uint8Array | null> {
  const reader = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(transform).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    // Stop as soon as the output passes what the caller expects, so a small bomb can't expand without limit.
    if (length > maxOutput) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** zlib deflate, as PDF's FlateDecode expects. */
export const deflate = async (bytes: Uint8Array) => (await pipe(bytes, new CompressionStream("deflate")))!;

/** zlib inflate; null when the output would pass `maxOutput` bytes. Throws on corrupt data. */
export const inflate = (bytes: Uint8Array, maxOutput: number) => pipe(bytes, new DecompressionStream("deflate"), maxOutput);
