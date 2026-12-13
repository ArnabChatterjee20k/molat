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
