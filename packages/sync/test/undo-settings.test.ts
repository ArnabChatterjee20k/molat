// Two people change the settings of one block, and one of them takes a change back (#1147).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Attrs, Block, Editor } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Pair } from "./support/editor-pair.ts";

const image: Block = { id: "b", type: "image", attrs: { src: "a.png", width: 100, height: 50 } };

function open(block = image) {
  const pair = new Pair([block, { id: "z", type: "paragraph", content: [{ text: "end" }] }]);
  const [ana, ben] = pair.sides.map((side) => side.editor) as [Editor, Editor];
  const run = (editor: Editor, ...command: Parameters<Editor["run"]>) => {
    expect(editor.run(...command).ok).toBe(true);
    pair.settle();
    pair.expectEditorsMatch();
    expect(ana.doc).toEqual(ben.doc);
  };
  const set = (editor: Editor, attrs: Attrs) => run(editor, "setBlockAttrs", { blockId: "b", attrs });
  return { ana, ben, run, set, settings: () => ana.doc.blocks.find(({ id }) => id === "b")!.attrs };
}

describe("undoing a change to a block's settings with someone else in the document", () => {
  it("keeps the caption they wrote since, and redo gives the size back", () => {
    const { ana, ben, run, set, settings } = open();
    set(ana, { width: 200, height: 100 });
    set(ben, { caption: "Us" });
    run(ana, "undo");
    expect(settings()).toEqual({ src: "a.png", width: 100, height: 50, caption: "Us" });
    run(ana, "redo");
    expect(settings()).toEqual({ src: "a.png", width: 200, height: 100, caption: "Us" });
    run(ben, "undo");
    expect(settings()).toEqual({ src: "a.png", width: 200, height: 100 });
  });

  it("still takes a change back when theirs to the same setting was undone", () => {
    const { ana, ben, run, set, settings } = open();
    set(ana, { align: "right" });
    set(ben, { align: "center" });
    run(ben, "undo");
    run(ana, "undo");
    expect(settings()).toEqual(image.attrs);
  });

  it("leaves everything one of them set when the other only undoes and redoes (property)", () => {
    const value = fc.constantFrom(null, "one", "two", "three");
    const act = fc.oneof(fc.record({ alt: value, caption: value }, { requiredKeys: [] }), fc.constantFrom("write", "undo", "undo", "redo"));
    fc.assert(
      fc.property(fc.array(act, { minLength: 3, maxLength: 12 }), (acts) => {
        const { ana, ben, set, run, settings } = open();
        // What Ben last gave the caption, until someone gives it another.
        let bens: string | undefined;
        for (const [i, act] of acts.entries()) {
          if (act === "write") {
            // Another caption each time: a change back to what it was before reads as an undo.
            bens = `Ben ${i}`;
            set(ben, { caption: bens });
          } else if (typeof act === "string") {
            if (ana.can(act)) run(ana, act);
            if (bens !== undefined) expect(settings()!.caption).toBe(bens);
          } else {
            const before = settings()!.caption ?? null;
            set(ana, act);
            if (act.caption !== undefined && act.caption !== before) bens = undefined;
          }
        }
      }),
      { numRuns: propertyRuns() },
    );
  });
});
