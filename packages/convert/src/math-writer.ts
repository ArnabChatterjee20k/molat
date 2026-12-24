// Loads what writes formulas as Office math, only for a document that has any.
import type { Block, Inline } from "@molat/engine";
import type { OfficeMath } from "./office-math.ts";

export const officeMathNamespace = "http://schemas.openxmlformats.org/officeDocument/2006/math";

/** What writes the formulas of these blocks, in up to `maxXml` characters; null when there are none. */
export async function officeMathFor(blocks: readonly Block[], maxXml?: number): Promise<OfficeMath | null> {
  return hasMath(blocks) ? new (await import("./office-math.ts")).OfficeMath(maxXml) : null;
}

function hasMath(blocks: readonly Block[]): boolean {
  const isMath = (inline: Inline) => !("text" in inline) && inline.type === "math";
  const stack = [...blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.type === "math_block" || block.content?.some(isMath)) return true;
    for (const child of block.children ?? []) stack.push(child);
  }
  return false;
}
