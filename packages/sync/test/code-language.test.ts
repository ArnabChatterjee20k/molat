// Two people in one code block: a language set by one and what the other types both stay, on both sides.
import { describe, expect, it } from "vitest";
import type { Block, Doc } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const start = (language?: string) => new Pair([{ id: "c", type: "code_block", ...(language ? { attrs: { language } } : {}), content: [{ text: "let a" }] } as Block]);
const setLanguage = (language: string) => ["setBlockType", { type: "code_block", attrs: { language }, blockId: "c" }] as const;
const shown = (doc: Doc) => [doc.blocks[0]!.attrs?.language, doc.blocks[0]!.content!.map((inline) => ("text" in inline ? inline.text : "")).join("")];

describe("a code block two people edit at once", () => {
  it("keeps one's language and the other's typing, and undo takes back the language alone", () => {
    const pair = start("css");
    const [ana, ben] = pair.sides;
    expect(ana.editor.run(...setLanguage("javascript")).ok).toBe(true);
    ben.editor.apply({ ops: [{ type: "insert_inline", blockId: "c", offset: 5, inlines: [{ text: " = 1" }] }], actor: ben.editor.actor });
    pair.settle();
    pair.expectEditorsMatch();
    for (const { editor } of pair.sides) expect(shown(editor.doc)).toEqual(["javascript", "let a = 1"]);
    expect(ana.editor.run("undo").ok).toBe(true);
    pair.settle();
    for (const { editor } of pair.sides) expect(shown(editor.doc)).toEqual(["css", "let a = 1"]);
  });

  it("ends in one language when both set one", () => {
    const pair = start();
    pair.sides.forEach(({ editor }, i) => editor.run(...setLanguage(["go", "rust"][i]!)));
    pair.settle();
    pair.expectEditorsMatch();
    expect(["go", "rust"]).toContain(pair.sides[0].editor.doc.blocks[0]!.attrs?.language);
  });
});
