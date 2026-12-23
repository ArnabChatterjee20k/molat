// Reading a file the person opens as their document. The file can come from anyone. No DOM.
import { fail, ok } from "@molat/engine";
import type { Block, Result, SchemaSpec } from "@molat/engine";
import { fromMarkdown } from "@molat/format";
import { hasUnsafeCharacter } from "./plain-text.ts";

/** The largest file worth reading, in bytes. The Markdown reader has its own, lower limits on the text. */
export const maxDocumentFileBytes = 1_048_576;

/** The blocks of a Markdown or plain text file. Fails when it is not text, holds no text, or is more than the reader takes. */
export function readOpenedDocument(source: string, schema: SchemaSpec): Result<readonly Block[]> {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (hasUnsafeCharacter(text, true)) return fail("not_text", "This is not a text file.", "Choose a Markdown or plain text file.");
  if (text.trim() === "") return fail("empty", "The file has no text.", "Choose another file.");
  const read = fromMarkdown(text, schema);
  if (!read.ok) return read;
  return read.value.blocks.length === 0 ? fail("empty", "The file has no text.", "Choose another file.") : ok(read.value.blocks);
}
