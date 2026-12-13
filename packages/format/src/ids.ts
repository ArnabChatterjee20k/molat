import type { BlockId } from "@molat/engine";

/** Ids that can be written in Molat Markdown: 1-64 characters of A-Z a-z 0-9 _ -. */
const portableId = /^[A-Za-z0-9_-]{1,64}$/;

export function isPortableId(id: string): boolean {
  return portableId.test(id);
}

const idComment = /^<!--\s*b:\s*([A-Za-z0-9_-]{1,64}(?:\s*\/\s*[A-Za-z0-9_-]{1,64})*)\s*-->$/;

/** The id path in `<!-- b:a/b/c -->`, outermost first, or null when `html` is not an id comment. */
export function readIdComment(html: string): string[] | null {
  const match = idComment.exec(html.trim());
  return match ? match[1]!.split("/").map((id) => id.trim()) : null;
}

/**
 * `<!-- b:a/b/c -->`, or "" when the anchor's id is not portable. Only ids after the last
 * non-portable one are written: leaving one out of the middle would shift the outer ids by one.
 */
export function writeIdComment(path: readonly BlockId[]): string {
  const firstWritten = path.findLastIndex((id) => !isPortableId(id)) + 1;
  const ids = path.slice(firstWritten);
  return ids.length ? `<!-- b:${ids.join("/")} -->` : "";
}

/** Stands in for an id Markdown can't write, in a column list. */
const noColumnId = "~";

/** `<!-- cols:a b ~ -->`: the ids of a pipe table's columns in order, `~` for one Markdown can't write; "" when none can be written. */
export function writeColumnsComment(ids: readonly string[]): string {
  const tokens = ids.map((id) => (isPortableId(id) ? id : noColumnId));
  return tokens.some((token) => token !== noColumnId) ? `<!-- cols:${tokens.join(" ")} -->` : "";
}

/** The column ids in `<!-- cols:a b ~ -->` (null for a `~`), or null when `html` is not a column comment. At most `maxColumns` ids. */
export function readColumnsComment(html: string, maxColumns: number): (string | null)[] | null {
  const text = html.trim();
  if (!text.startsWith("<!--") || !text.endsWith("-->") || text.length < 7) return null;
  const inner = text.slice(4, -3).trim();
  if (!inner.startsWith("cols:")) return null;
  const tokens = inner.slice(5).trim().split(/\s+/);
  if (tokens.length > maxColumns || !tokens.every((token) => token === noColumnId || isPortableId(token))) return null;
  return tokens.map((token) => (token === noColumnId ? null : token));
}

/** Makes a short random block id. Callers check it against ids already in use. */
export function randomBlockId(): string {
  // One getRandomValues call per 512 ids: a call per id dominated reading large documents.
  if (randomOffset + 8 > randomPool.length) {
    crypto.getRandomValues(randomPool);
    randomOffset = 0;
  }
  let id = "";
  for (let i = 0; i < 8; i++) id += idAlphabet[randomPool[randomOffset++]! % idAlphabet.length];
  return id;
}

const idAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
const randomPool = new Uint8Array(4096);
let randomOffset = randomPool.length;
