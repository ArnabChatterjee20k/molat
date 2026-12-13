// Reads JSON that came from the other side of the wire: capped in size and nesting before it is parsed.

/** Deepest nesting of objects and arrays either side accepts. A Molat document nests far less. */
export const maxJsonDepth = 128;

/** True when no object or array in `text` nests deeper than `maxDepth`. One pass, so linear in `text`. */
export function isNestingWithin(text: string, maxDepth: number): boolean {
  let depth = 0;
  let isInString = false;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (isInString) {
      if (code === 0x5c) index++;
      else if (code === 0x22) isInString = false;
    } else if (code === 0x22) isInString = true;
    else if (code === 0x7b || code === 0x5b) {
      if (++depth > maxDepth) return false;
    } else if (code === 0x7d || code === 0x5d) depth--;
  }
  return true;
}

/** The parsed value, or undefined when `text` isn't JSON or nests too deep. */
export function parseJson(text: string): unknown {
  if (!isNestingWithin(text, maxJsonDepth)) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** True for a value shaped like a Molat `Doc` at the top: an object with a `blocks` array. */
export function isDocShaped(value: unknown): value is { blocks: unknown[] } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Array.isArray((value as { blocks?: unknown }).blocks);
}
