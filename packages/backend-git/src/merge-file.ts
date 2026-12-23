// A block-by-block merge of the editor's document into a document file that changed outside the editor. Shared by the local and GitHub stores.
import { isBackendError } from "@molat/backend";
import type { Doc } from "@molat/engine";
import { readMarkdownFile, writeMarkdownFile, type MarkdownFileReadOptions } from "./markdown-file.ts";
import { mergeByBlock, type BlockMerge } from "./merge-blocks.ts";

/**
 * Merges `ours` into the file as it is now (`currentText`), from the file the editor loaded (`baseText`), each read with
 * the store's caps (`readOptions`). Null when it can't be done: the base has no block ids to merge by, or a side can't be read.
 */
export function mergeIntoFile(baseText: string, ours: Doc, currentText: string, readOptions: MarkdownFileReadOptions): BlockMerge | null {
  if (!baseText.includes("<!-- b:")) return null;
  try {
    // The editor's document is put in the form a file gives, so a block that only differs in detail (an empty `attrs`, split text runs) isn't a change.
    const normalisedOurs = writeMarkdownFile(ours, "", readOptions).doc;
    return mergeByBlock(readMarkdownFile(baseText, readOptions).doc, normalisedOurs, readMarkdownFile(currentText, readOptions).doc, readOptions.schema);
  } catch (error) {
    // A file that can't be read is no base for a merge.
    if (isBackendError(error) && (error.kind === "invalid" || error.kind === "too-large")) return null;
    throw error;
  }
}
