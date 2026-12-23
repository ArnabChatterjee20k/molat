// Two people on one video, sound or file: different things they do at once, and what happens when both change it.
import { describe, expect, it } from "vitest";
import { Pair } from "./support/editor-pair.ts";

describe.each(["video_player", "audio_player", "file_download"])("a %s two people edit at once", (type) => {
  const start = () => new Pair([{ id: "m", type, attrs: { src: "a.mp4", later: 1 } }, { id: "p", type: "paragraph", content: [{ text: "Under it" }] }]);

  it("keeps one's caption and the other's text and file, and each undoes only their own", () => {
    const pair = start();
    const [ana, ben] = pair.sides;
    expect(ana.editor.run("setBlockAttrs", { blockId: "m", attrs: { caption: "Take two" } }).ok).toBe(true);
    const head = { blockId: "p", offset: 8 };
    expect(ben.editor.run("insertAtom", { type, attrs: { src: "b.mp4" } }, { before: { ops: [], selectionAfter: { kind: "text", anchor: head, head } } }).ok).toBe(true);
    pair.settle();
    pair.expectEditorsMatch();
    const media = () => ana.editor.doc.blocks.filter((block) => block.type === type).map((block) => block.attrs);
    expect(media()).toEqual(expect.arrayContaining([{ src: "a.mp4", later: 1, caption: "Take two" }, { src: "b.mp4" }]));
    expect(ana.editor.run("undo").ok).toBe(true);
    pair.settle();
    pair.expectEditorsMatch();
    expect(media()).toEqual(expect.arrayContaining([{ src: "a.mp4", later: 1 }, { src: "b.mp4" }]));
  });

  it("ends the same on both sides when both replace it, and when one removes it", () => {
    const pair = start();
    const [ana, ben] = pair.sides;
    pair.sides.forEach(({ editor }, i) => editor.run("setBlockAttrs", { blockId: "m", attrs: { src: ["b.mp4", "c.mp4"][i]! } }));
    pair.settle();
    pair.expectEditorsMatch();
    expect(["b.mp4", "c.mp4"]).toContain(ana.editor.doc.blocks[0]!.attrs?.src);
    ana.editor.run("setBlockAttrs", { blockId: "m", attrs: { caption: "C" } });
    ben.editor.apply({ ops: [{ type: "remove_block", blockId: "m" }], actor: ben.editor.actor });
    pair.settle();
    pair.expectEditorsMatch();
    expect(ana.editor.doc.blocks.map((block) => block.id)).toEqual(["p"]);
  });
});
