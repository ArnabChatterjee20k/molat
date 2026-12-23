// How a document file is read and written: front matter kept as it is, then Molat Markdown with block ids.
import { BackendError } from "@molat/backend";
import { createBlockId, ok, type BlockId, type Doc, type Result, type SchemaSpec } from "@molat/engine";
import { fromMarkdown, toMarkdown } from "@molat/format";
import { leadingPartOf } from "./front-matter.ts";
import type { NamedDoc } from "./repeated-blocks.ts";
import { withStableIds } from "./stable-ids.ts";

export interface MarkdownFileReadOptions {
  readonly schema: SchemaSpec;
  /** The longest text to read, in characters. */
  readonly maxLength: number;
  /** The most parsing work the file may need (`maxWork` of `fromMarkdown`). */
  readonly maxWork: number;
  /** Whether pending suggestions and comment anchors are read from the file. Default true: a save writes them, and a load must not lose them. */
  readonly keepReviewMarks?: boolean;
}

function readMarkdown(markdown: string, options: MarkdownFileReadOptions): Result<NamedDoc> {
  const made = new Set<BlockId>();
  const read = fromMarkdown(markdown, options.schema, {
    createId: () => {
      const id = createBlockId((candidate) => made.has(candidate));
      made.add(id);
      return id;
    },
    maxLength: options.maxLength,
    maxWork: options.maxWork,
    keepReviewMarks: options.keepReviewMarks !== false,
  });
  return read.ok ? ok(withStableIds(read.value, made)) : read;
}

/** The document in a file's text (blocks without an id get the same one on every read), and its leading part (front matter), which a save keeps. */
export function readMarkdownFile(text: string, options: MarkdownFileReadOptions): NamedDoc & { readonly leading: string } {
  const leading = leadingPartOf(text);
  const result = readMarkdown(text.slice(leading.length), options);
  if (!result.ok) {
    const kind = result.error.code === "too_large" || result.error.code === "too_deep" ? "too-large" : "invalid";
    throw new BackendError(kind, `the document file can't be read as Molat Markdown (${result.error.code})`);
  }
  return { ...result.value, leading };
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
  return { text: leadingPartOf(existingText) + markdown, doc: readBack.value.doc };
}
