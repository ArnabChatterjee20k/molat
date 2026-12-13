// Helpers for the suggestion mode tests: documents as short strings, with suggestion ids numbered by first appearance.
import { isTextRun } from "../src/index.ts";
import type { Actor, Block, Doc, Inline, Mark } from "../src/index.ts";

/** An insertion mark, as suggestion mode writes it. */
export function insertion(suggestion: string, author: Actor): Mark {
  return { type: "insertion", attrs: { suggestion, author: { ...author } } };
}

/** A deletion mark, as suggestion mode writes it. */
export function deletion(suggestion: string, author: Actor): Mark {
  return { type: "deletion", attrs: { suggestion, author: { ...author } } };
}

function textBlocksOf(blocks: readonly Block[]): Block[] {
  return blocks.flatMap((block) => (block.content ? [block] : textBlocksOf(block.children ?? [])));
}

/**
 * Each text block as a string: plain text as it is, an atom as `<type>`, suggested text as
 * `{+n:text}` (insertion) or `{-n:text}` (deletion), where n numbers the suggestion ids in order of
 * first appearance (ids are random). A run with both marks reads `{+n-m:text}`.
 */
export function outline(doc: Doc): string[] {
  const numbers = new Map<string, number>();
  const numberOf = (id: unknown) => {
    const key = String(id);
    if (!numbers.has(key)) numbers.set(key, numbers.size + 1);
    return numbers.get(key)!;
  };
  const textOf = (inline: Inline) => (isTextRun(inline) ? inline.text : `<${inline.type}>`);
  return textBlocksOf(doc.blocks).map((block) =>
    (block.content ?? [])
      .map((inline) => {
        const inserted = (inline.marks ?? []).filter((mark) => mark.type === "insertion").map((mark) => `+${numberOf(mark.attrs?.suggestion)}`);
        const removed = (inline.marks ?? []).filter((mark) => mark.type === "deletion").map((mark) => `-${numberOf(mark.attrs?.suggestion)}`);
        const tags = [...inserted, ...removed].join("");
        return tags ? `{${tags}:${textOf(inline)}}` : textOf(inline);
      })
      .join(""),
  );
}
