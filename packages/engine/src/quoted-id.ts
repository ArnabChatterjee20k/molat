/** The longest part of an id from input that a message repeats. */
const QUOTED_ID_LENGTH = 64;

/** An id from input, for a message: cut to a fixed length (never in the middle of a surrogate pair) so a message never grows with the request. */
export function quotedId(id: string): string {
  let end = Math.min(id.length, QUOTED_ID_LENGTH);
  if (end < id.length && end > 0 && isHighSurrogate(id.charCodeAt(end - 1))) end--;
  return `"${id.slice(0, end)}${end < id.length ? "..." : ""}"`;
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}
