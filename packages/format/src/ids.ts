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

/** `<!-- b:a/b/c -->` for the portable ids in `path`; empty when none are portable. */
export function writeIdComment(path: readonly BlockId[]): string {
  const ids = path.filter(isPortableId);
  return ids.length ? `<!-- b:${ids.join("/")} -->` : "";
}

/** Makes a short random block id. Callers check it against ids already in use. */
export function randomBlockId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let id = "";
  for (const byte of bytes) id += alphabet[byte % alphabet.length];
  return id;
}
