// Two people on one image: different things they do at once, and what happens when both change the image itself.
import { describe, expect, it } from "vitest";
import { Pair } from "./support/editor-pair.ts";

const start = () => new Pair([{ id: "i", type: "image", attrs: { src: "a.png", later: 1 } }, { id: "p", type: "paragraph", content: [{ text: "Under it" }] }]);

describe("an image two people edit at once", () => {
  it("keeps one's caption and the other's text under it, and each undoes only their own", () => {
    const pair = start();
    const [ana, ben] = pair.sides;
    expect(ana.editor.run("setBlockAttrs", { blockId: "i", attrs: { caption: "Hills" } }).ok).toBe(true);
    ben.editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 8, inlines: [{ text: "!" }] }], actor: ben.editor.actor });
    pair.settle();
    pair.expectEditorsMatch();
    expect(ben.editor.doc.blocks).toMatchObject([{ attrs: { src: "a.png", later: 1, caption: "Hills" } }, { content: [{ text: "Under it!" }] }]);
    expect(ana.editor.run("undo").ok).toBe(true);
    pair.settle();
    for (const { editor } of pair.sides) expect(editor.doc.blocks).toMatchObject([{ attrs: { src: "a.png", later: 1 } }, { content: [{ text: "Under it!" }] }]);
    expect(ben.editor.doc.blocks[0]!.attrs).not.toHaveProperty("caption");
  });

  it("keeps both when one's change arrives before the other's", () => {
    const pair = start();
    const [ana, ben] = pair.sides;
    ana.editor.run("setBlockAttrs", { blockId: "i", attrs: { width: 200, height: 100 } });
    pair.settle();
    ben.editor.run("setBlockAttrs", { blockId: "i", attrs: { align: "right" } });
    pair.settle();
    pair.expectEditorsMatch();
    expect(ana.editor.doc.blocks[0]!.attrs).toEqual({ src: "a.png", later: 1, width: 200, height: 100, align: "right" });
  });

  // An image's attrs travel as one value, so at the very same moment one of the two changes stays.
  it("ends the same on both sides, with one of the captions whole, when both write one", () => {
    const pair = start();
    pair.sides.forEach(({ editor }, i) => editor.run("setBlockAttrs", { blockId: "i", attrs: { caption: ["Hills", "A low sun"][i]! } }));
    pair.settle();
    pair.expectEditorsMatch();
    expect(["Hills", "A low sun"]).toContain(pair.sides[0].editor.doc.blocks[0]!.attrs?.caption);
  });

  it("lets go of a change to an image the other removed", () => {
    const pair = start();
    const [ana, ben] = pair.sides;
    ana.editor.run("setBlockAttrs", { blockId: "i", attrs: { caption: "Hills" } });
    ben.editor.apply({ ops: [{ type: "remove_block", blockId: "i" }], actor: ben.editor.actor });
    pair.settle();
    pair.expectEditorsMatch();
    expect(ana.editor.doc.blocks.map((block) => block.id)).toEqual(["p"]);
  });
});
