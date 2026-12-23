// Two people and equations: every edit reaches both copies, and they end up the same.
import { describe, expect, it } from "vitest";
import type { Block, Inline } from "@molat/engine";
import { Pair, type Side } from "./support/editor-pair.ts";

const math = (tex: string): Inline => ({ type: "math", attrs: { tex } });
const line: Block = { id: "p", type: "paragraph", content: [{ text: "So " }, math("x"), { text: " holds" }] };
const start = () => new Pair([line, { id: "m", type: "math_block", attrs: { tex: "a" } }]);
const inlineText = (inline: Inline): string => ("text" in inline ? inline.text : `<${String(inline.attrs!.tex)}>`);
const shown = ({ editor }: Side): string[] =>
  editor.doc.blocks.map((block) => (block.type === "math_block" ? `[${String(block.attrs!.tex)}]` : (block.content ?? []).map(inlineText).join("")));

/** Selects the inline equation and replaces it, as the popover does. */
function setInline({ editor }: Side, tex: string): void {
  editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId: "p", offset: 3 }, head: { blockId: "p", offset: 4 } } });
  expect(editor.run("insertAtom", { type: "math", attrs: { tex } }).ok).toBe(true);
}

describe("equations two people edit at once", () => {
  it("keeps an equation one changes and the text the other types, and undoes only the change", () => {
    const pair = start();
    const [ana, ben] = pair.sides;
    setInline(ana, "x^2");
    ben.editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 10, inlines: [{ text: "!" }] }], actor: ben.editor.actor });
    pair.settle();
    pair.expectEditorsMatch();
    for (const side of pair.sides) expect(shown(side)).toEqual(["So <x^2> holds!", "[a]"]);
    expect(ana.editor.run("undo").ok).toBe(true);
    pair.settle();
    pair.expectEditorsMatch();
    for (const side of pair.sides) expect(shown(side)).toEqual(["So <x> holds!", "[a]"]);
  });

  it("ends in one TeX when both change the same equation block", () => {
    const pair = start();
    pair.sides.forEach(({ editor }, i) => expect(editor.run("setBlockAttrs", { blockId: "m", attrs: { tex: ["b", "c"][i]! } }).ok).toBe(true));
    pair.settle();
    pair.expectEditorsMatch();
    expect(["[b]", "[c]"]).toContain(shown(pair.sides[0])[1]);
  });

  it("loses neither version when both change the same inline equation", () => {
    const pair = start();
    pair.sides.forEach((side, i) => setInline(side, ["y", "z"][i]!));
    pair.settle();
    pair.expectEditorsMatch();
    expect(["So <y><z> holds", "So <z><y> holds"]).toContain(shown(pair.sides[0])[0]);
  });

  it("ends the same when one deletes the equation the other changes", () => {
    const pair = start();
    const [ana, ben] = pair.sides;
    expect(ana.editor.apply({ ops: [{ type: "remove_block", blockId: "m" }], actor: ana.editor.actor }).ok).toBe(true);
    expect(ben.editor.run("setBlockAttrs", { blockId: "m", attrs: { tex: "b" } }).ok).toBe(true);
    pair.settle();
    pair.expectEditorsMatch();
  });
});
