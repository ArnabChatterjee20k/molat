// How a callout looks in a file: its tone in words above its blocks, and a border in the tone's color beside them.
import { calloutTone, calloutTones } from "@molat/engine";
import type { Block, CalloutTone } from "@molat/engine";

/** The color of each tone's border, as RRGGBB: the ones the editor shows on a light page. */
export const calloutColors: Readonly<Record<CalloutTone, string>> = { note: "0B62C4", tip: "176F31", important: "7A3FC9", warning: "8A5700", caution: "B42318" };

/** The type of the line that names a callout's tone, for the writer: no document has it. */
export const calloutLabelType = "callout_label";

/**
 * The blocks with a line that names its tone at the start of each callout. The same blocks when there are none.
 * `replaced` is called with each new block and the one it was made from: the callout, for the line. Recurses once per
 * level: cap the nesting first.
 */
export function withCalloutLabels(blocks: readonly Block[], replaced: (made: Block, from: Block) => void): readonly Block[] {
  let isSame = true;
  const written = blocks.map((block) => {
    let children = block.children && withCalloutLabels(block.children, replaced);
    if (block.type === "callout") {
      const label: Block = { id: `${block.id}:tone`, type: calloutLabelType, content: [{ text: calloutTones[calloutTone(block.attrs)], marks: [{ type: "bold" }] }] };
      replaced(label, block);
      children = [label, ...(children ?? [])];
    }
    if (!children || children === block.children) return block;
    isSame = false;
    const copy: Block = { ...block, children };
    replaced(copy, block);
    return copy;
  });
  return isSame ? blocks : written;
}
