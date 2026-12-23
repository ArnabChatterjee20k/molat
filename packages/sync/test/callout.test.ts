// Two people in one callout: a tone, text and a new block set at once all stay, on both sides.
import { describe, expect, it } from "vitest";
import type { Block, Doc } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const outline = (doc: Doc): unknown[] => doc.blocks.map(function shape(block): unknown {
  return block.children ? [block.type, block.attrs?.tone ?? "note", ...block.children.map(shape)] : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");
});

const start = () => new Pair([{ id: "c", type: "callout", children: [p("a", "Mind the gap")] }, p("z", "after")]);

describe("a callout two people edit at once", () => {
  it("keeps one's tone and the other's text and new block", () => {
    const pair = start();
    const [ana, ben] = pair.sides;
    expect(ana.editor.run("toggleContainer", { type: "callout", attrs: { tone: "warning" }, containerId: "c" }).ok).toBe(true);
    ben.editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 12, inlines: [{ text: "!" }] }, { type: "insert_block", parentId: "c", index: 1, block: p("b", "Twice") }], actor: ben.editor.actor });
    pair.settle();
    pair.expectEditorsMatch();
    for (const { editor } of pair.sides) expect(outline(editor.doc)).toEqual([["callout", "warning", "Mind the gap!", "Twice"], "after"]);
    expect(ana.editor.run("undo").ok).toBe(true);
    pair.settle();
    for (const { editor } of pair.sides) expect(outline(editor.doc)).toEqual([["callout", "note", "Mind the gap!", "Twice"], "after"]);
  });

  it("keeps what one types in it while the other removes it", () => {
    const pair = start();
    const [ana, ben] = pair.sides;
    expect(ana.editor.run("toggleContainer", { type: "callout", containerId: "c" }).ok).toBe(true);
    ben.editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 12, inlines: [{ text: "!" }] }], actor: ben.editor.actor });
    pair.settle();
    pair.expectEditorsMatch();
    for (const { editor } of pair.sides) expect(outline(editor.doc)).toEqual(["Mind the gap!", "after"]);
  });

  it("ends in one tone when both set one", () => {
    const pair = start();
    pair.sides.forEach(({ editor }, i) => editor.run("toggleContainer", { type: "callout", attrs: { tone: ["tip", "caution"][i]! }, containerId: "c" }));
    pair.settle();
    pair.expectEditorsMatch();
    expect(["tip", "caution"]).toContain(pair.sides[0].editor.doc.blocks[0]!.attrs?.tone);
  });
});
