// The document as Markdown to take along, and what to call a file of it. No DOM.
import { contentText, findBlockSuggestions, findSuggestions, textBlocks } from "@molat/engine";
import type { Doc } from "@molat/engine";
import { toMarkdown } from "@molat/format";

export interface DocumentMarkdown {
  /** The text without the suggestions nobody has accepted yet. */
  readonly markdown: string;
  /** See `leftOutNote`. */
  readonly note: string;
}

/** What to say with a copy of the text that is without the suggestions waiting in it; "" when there are none. */
export function leftOutNote(doc: Doc): string {
  const waiting = new Set([...findSuggestions(doc), ...findBlockSuggestions(doc).map(({ suggestion }) => ({ id: suggestion }))].map(({ id }) => id)).size;
  return waiting === 0 ? "" : ` It has your text without the ${waiting === 1 ? "suggestion" : `${waiting} suggestions`} you haven't accepted.`;
}

export function documentMarkdown(doc: Doc): DocumentMarkdown {
  return { markdown: toMarkdown(doc), note: leftOutNote(doc) };
}

const maxNameChars = 60;

/** A file name from the first heading, or from the first text without one. */
export function documentFileName(doc: Doc, extension: string): string {
  const blocks = [...textBlocks(doc)];
  const title = blocks.find((block) => block.type === "heading") ?? blocks[0];
  // Letters and digits of any script; the rest can mean something in a path.
  const words = contentText(title?.content ?? []).slice(0, 500).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  let name = "";
  for (const word of words) {
    const longer = name === "" ? word : `${name}-${word}`;
    if (longer.length > maxNameChars) break;
    name = longer;
  }
  return `${name.toLowerCase() || "document"}.${extension}`;
}
