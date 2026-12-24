// The document as Markdown to take along, and the name of its file. No DOM.
import { contentText, findBlockSuggestions, findSuggestions, textBlocks } from "@molat/engine";
import type { Doc } from "@molat/engine";
import { toMarkdown } from "@molat/format";

export interface DocumentMarkdown {
  /** The text without the suggestions nobody has accepted yet. */
  readonly markdown: string;
  /** What to say about those suggestions; "" when there are none. */
  readonly note: string;
}

export function documentMarkdown(doc: Doc): DocumentMarkdown {
  const waiting = new Set([...findSuggestions(doc), ...findBlockSuggestions(doc).map(({ suggestion }) => ({ id: suggestion }))].map(({ id }) => id)).size;
  return { markdown: toMarkdown(doc), note: waiting === 0 ? "" : ` It has your text without the ${waiting === 1 ? "suggestion" : `${waiting} suggestions`} you haven't accepted.` };
}

const maxNameChars = 60;

/** A file name from the first heading, or from the first text without one. */
export function markdownFileName(doc: Doc): string {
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
  return `${name.toLowerCase() || "document"}.md`;
}
