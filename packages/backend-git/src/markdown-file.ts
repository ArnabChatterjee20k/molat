// How a document file is read and written: front matter kept as it is, then Molat Markdown with block ids.
import { BackendError } from "@molat/backend";
import type { Doc, SchemaSpec } from "@molat/engine";
import { fromMarkdown, toMarkdown } from "@molat/format";
import { leadingPartOf } from "./front-matter.ts";

export interface MarkdownFileReadOptions {
  readonly schema: SchemaSpec;
  /** The longest text to read, in characters. */
  readonly maxLength: number;
  readonly keepReviewMarks?: boolean;
}

/** The document in a file's text, and its leading part (front matter), which a save keeps. */
export function readMarkdownFile(text: string, options: MarkdownFileReadOptions): { readonly doc: Doc; readonly leading: string } {
  const leading = leadingPartOf(text);
  const result = fromMarkdown(text.slice(leading.length), options.schema, {
    maxLength: options.maxLength,
    ...(options.keepReviewMarks === true ? { keepReviewMarks: true } : {}),
  });
  if (!result.ok) {
    const kind = result.error.code === "too_large" ? "too-large" : "invalid";
    throw new BackendError(kind, `the document file can't be read as Molat Markdown (${result.error.code})`);
  }
  return { doc: result.value, leading };
}

/** The text of a file that holds `doc`, after the existing file's leading part. */
export function writeMarkdownFile(doc: Doc, existingText: string): string {
  let markdown: string;
  try {
    markdown = toMarkdown(doc, { ids: true });
  } catch {
    throw new BackendError("invalid", "the document can't be written as Markdown");
  }
  return leadingPartOf(existingText) + markdown;
}
