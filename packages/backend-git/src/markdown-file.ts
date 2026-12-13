// How a document file is read and written: front matter kept as it is, then Molat Markdown with block ids.
import { BackendError } from "@molat/backend";
import type { Doc, SchemaSpec } from "@molat/engine";
import { fromMarkdown, markdownWorkOf, toMarkdown } from "@molat/format";
import { leadingPartOf } from "./front-matter.ts";

export interface MarkdownFileReadOptions {
  readonly schema: SchemaSpec;
  /** The longest text to read, in characters. */
  readonly maxLength: number;
  /** The most parsing work the file may need (`maxWork` of `fromMarkdown`). */
  readonly maxWork: number;
  readonly keepReviewMarks?: boolean;
}

/** The document in a file's text, and its leading part (front matter), which a save keeps. */
export function readMarkdownFile(text: string, options: MarkdownFileReadOptions): { readonly doc: Doc; readonly leading: string } {
  const leading = leadingPartOf(text);
  const result = fromMarkdown(text.slice(leading.length), options.schema, {
    maxLength: options.maxLength,
    maxWork: options.maxWork,
    ...(options.keepReviewMarks === true ? { keepReviewMarks: true } : {}),
  });
  if (!result.ok) {
    const kind = result.error.code === "too_large" ? "too-large" : "invalid";
    throw new BackendError(kind, `the document file can't be read as Molat Markdown (${result.error.code})`);
  }
  return { doc: result.value, leading };
}

/**
 * The text of a file that holds `doc`, after the existing file's leading part. A document that
 * would need more than `maxWork` to read back is refused as `too-large`, so every saved file loads again.
 */
export function writeMarkdownFile(doc: Doc, existingText: string, maxWork: number): string {
  let markdown: string;
  try {
    markdown = toMarkdown(doc, { ids: true });
  } catch {
    throw new BackendError("invalid", "the document can't be written as Markdown");
  }
  let work = 0;
  try {
    work = markdownWorkOf(markdown);
  } catch {
    // Too deep to read back: readMarkdownFile reports it the same way when the file is loaded.
  }
  if (work > maxWork) throw new BackendError("too-large", `the document needs more parsing work than the limit of ${maxWork} to read back`);
  return leadingPartOf(existingText) + markdown;
}
