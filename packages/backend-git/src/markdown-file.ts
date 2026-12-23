// How a document file is read and written: front matter kept as it is, then Molat Markdown with block ids.
import { BackendError } from "@molat/backend";
import type { Doc, Result, SchemaSpec } from "@molat/engine";
import { fromMarkdown, toMarkdown } from "@molat/format";
import { leadingPartOf } from "./front-matter.ts";

export interface MarkdownFileReadOptions {
  readonly schema: SchemaSpec;
  /** The longest text to read, in characters. */
  readonly maxLength: number;
  /** The most parsing work the file may need (`maxWork` of `fromMarkdown`). */
  readonly maxWork: number;
  /** Whether pending suggestions and comment anchors are read from the file. Default true: a save writes them, and a load must not lose them. */
  readonly keepReviewMarks?: boolean;
}

function readMarkdown(markdown: string, options: MarkdownFileReadOptions): Result<Doc> {
  return fromMarkdown(markdown, options.schema, {
    maxLength: options.maxLength,
    maxWork: options.maxWork,
    keepReviewMarks: options.keepReviewMarks !== false,
  });
}

/** The document in a file's text, and its leading part (front matter), which a save keeps. */
export function readMarkdownFile(text: string, options: MarkdownFileReadOptions): { readonly doc: Doc; readonly leading: string } {
  const leading = leadingPartOf(text);
  const result = readMarkdown(text.slice(leading.length), options);
  if (!result.ok) {
    const kind = result.error.code === "too_large" || result.error.code === "too_deep" ? "too-large" : "invalid";
    throw new BackendError(kind, `the document file can't be read as Molat Markdown (${result.error.code})`);
  }
  return { doc: result.value, leading };
}

/**
 * The text of a file that holds `doc`, after the existing file's leading part, and `doc` as that file reads back.
 * The file is read back with the caps a load uses, so every file a save writes loads again: a document longer than
 * `maxLength`, needing more than `maxWork` or nesting deeper than the reader takes is refused as `too-large`.
 */
export function writeMarkdownFile(doc: Doc, existingText: string, options: MarkdownFileReadOptions): { readonly text: string; readonly doc: Doc } {
  let markdown: string;
  try {
    markdown = toMarkdown(doc, { ids: true });
  } catch {
    throw new BackendError("invalid", "the document can't be written as Markdown");
  }
  const readBack = readMarkdown(markdown, options);
  if (!readBack.ok) {
    const kind = readBack.error.code === "too_large" || readBack.error.code === "too_deep" ? "too-large" : "invalid";
    throw new BackendError(kind, `the document can't be saved: its file would not load again (${readBack.error.code})`);
  }
  return { text: leadingPartOf(existingText) + markdown, doc: readBack.value };
}
