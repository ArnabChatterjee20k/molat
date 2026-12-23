// A block-by-block merge of the editor's document into a document file that changed outside the editor. Shared by the local and GitHub stores.
import { isBackendError } from "@molat/backend";
import type { Doc } from "@molat/engine";
import { readMarkdownFile, writeMarkdownFile, type MarkdownFileReadOptions } from "./markdown-file.ts";
import { mergeByBlock, type BlockMerge } from "./merge-blocks.ts";
import { editsUnsureBlock } from "./repeated-blocks.ts";

/**
 * Merges `ours` into the file as it is now (`currentText`), from the file the editor loaded (`baseText`), each read with
 * the store's caps (`readOptions`). Null when it can't be done: the base has no block ids to merge by, a side can't be
 * read, or the editor changed a block without an id that can't be told from others with the same text.
 */
export function mergeIntoFile(baseText: string, ours: Doc, currentText: string, readOptions: MarkdownFileReadOptions): BlockMerge | null {
  if (!baseText.includes("<!-- b:")) return null;
  try {
    // The editor's document is put in the form a file gives, so a block that only differs in detail (an empty `attrs`, split text runs) isn't a change.
    const normalisedOurs = writeMarkdownFile(ours, "", readOptions).doc;
    const base = readMarkdownFile(baseText, readOptions);
    const theirs = readMarkdownFile(currentText, readOptions);
    if (editsUnsureBlock(base, normalisedOurs, theirs)) return null;
    return mergeByBlock(base.doc, normalisedOurs, theirs.doc, readOptions.schema);
  } catch (error) {
    // A file that can't be read is no base for a merge.
    if (isBackendError(error) && (error.kind === "invalid" || error.kind === "too-large")) return null;
    throw error;
  }
}
