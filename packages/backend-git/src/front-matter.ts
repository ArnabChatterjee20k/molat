// A document file may start with a byte-order mark and YAML front matter. Molat keeps both as they are.

const bom = "﻿";
/** Front matter longer than this isn't recognised, so the scan for its end stays short. */
const maxFrontMatterLength = 64 * 1024;

/**
 * The part of `text` that Molat doesn't own: the byte-order mark, the front matter between two `---` lines
 * (or `---` and `...`), and the blank lines after it. Empty when there is none.
 */
export function leadingPartOf(text: string): string {
  let end = text.startsWith(bom) ? bom.length : 0;
  const start = end;
  if (/^---[ \t]*\r?\n/.test(text.slice(start, start + 16))) {
    let lineStart = text.indexOf("\n", start) + 1;
    let closed = false;
    while (lineStart > 0 && lineStart < text.length && lineStart - start <= maxFrontMatterLength) {
      let lineEnd = text.indexOf("\n", lineStart);
      if (lineEnd === -1) lineEnd = text.length;
      const line = text.slice(lineStart, lineEnd).replace(/[ \t\r]+$/, "");
      lineStart = lineEnd + 1;
      if (line === "---" || line === "...") {
        closed = true;
        break;
      }
    }
    if (closed) end = Math.min(lineStart, text.length);
  }
  // Blank lines between the front matter and the body belong to it, so a save leaves them alone.
  if (end > start) {
    while (end < text.length) {
      const lineEnd = text.indexOf("\n", end);
      if (lineEnd === -1 || text.slice(end, lineEnd).trim() !== "") break;
      end = lineEnd + 1;
    }
  }
  return text.slice(0, end);
}
