// A block-by-block merge of the editor's document into a document file that changed outside the editor. Shared by the local and GitHub stores.
import { isBackendError } from "@molat/backend";
import type { Doc } from "@molat/engine";
import { writeMarkdownFile } from "./markdown-file.ts";
import { mergeByBlock, type BlockMerge } from "./merge-blocks.ts";

/**
 * Merges `ours` into the file as it is now (`currentText`), from the file the editor loaded (`baseText`). Null when it can't be
 * done: the base has no block ids to merge by, or a side can't be read. `read` reads a file's text with the store's caps and
 * throws a BackendError (`invalid`, `too-large`) when it can't.
 */
export function mergeIntoFile(baseText: string, ours: Doc, currentText: string, read: (text: string) => Doc, maxMarkdownWork: number): BlockMerge | null {
  if (!baseText.includes("<!-- b:")) return null;
  try {
    // The editor's document is put in the form a file gives, so a block that only differs in detail (an empty `attrs`, split text runs) isn't a change.
    const normalisedOurs = read(writeMarkdownFile(ours, "", maxMarkdownWork));
    return mergeByBlock(read(baseText), normalisedOurs, read(currentText));
  } catch (error) {
    // A file that can't be read is no base for a merge.
    if (isBackendError(error) && (error.kind === "invalid" || error.kind === "too-large")) return null;
    throw error;
  }
}
