// Someone types in the empty line that keeps the former place of a moved block, while someone else resolves the move (#1122).
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { findBlockSuggestions, validateDoc, type Block, type Editor } from "@molat/engine";
import { readDoc } from "../src/index.ts";
import { Pair } from "./support/editor-pair.ts";

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const item = (id: string, text: string, ...nested: Block[]): Block => ({ id, type: "list_item", children: [p(`${id}-text`, text), ...nested] });
const list = (id: string, ...children: Block[]): Block => ({ id, type: "bullet_list", children });
const outline = [list("l", item("a", "one"), item("b", "two", list("n", item("c", "three"), item("d", "four")))), p("last", "end")];

/** The document as nested lists of type and text. */
const shape = (blocks: readonly Block[]): unknown[] => blocks.map(({ type, content, children }) => (children ? { [type]: shape(children) } : (content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")));
const caretIn = (editor: Editor, blockId: string): void => {
  const point = { blockId, offset: 0 };
  expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point } }).ok).toBe(true);
};
/** The line in the block that keeps the former place of `id`. */
function formerLine(editor: Editor, id: string): string {
  const find = (blocks: readonly Block[]): Block | undefined => blocks.map((block) => (block.suggestion?.moved === id ? block : find(block.children ?? []))).find((found) => found !== undefined);
  let line = find(editor.doc.blocks)!;
  while (line.children) line = line.children[0]!;
  return line.id;
}

/** Ana suggests moving `id` with `command`, and Ben hears of it. */
function moved(blocks: readonly Block[], id: string, lineId: string, command: string, args?: Record<string, unknown>) {
  const pair = new Pair(blocks);
  const [{ editor: ana }, { editor: ben }] = pair.sides;
  expect(ana.run("setSuggesting", { on: true }).ok).toBe(true);
  caretIn(ana, lineId);
  expect(ana.run(command, args).ok).toBe(true);
  pair.settle();
  const type = (text: string): void => {
    caretIn(ben, formerLine(ben, id));
    expect(ben.run("insertText", { text }).ok).toBe(true);
  };
  /** Everything arrives: both have the same valid document, as has someone who opens it now. */
  const settled = (): unknown[] => {
    pair.settle();
    pair.expectEditorsMatch();
    expect(ben.doc).toEqual(ana.doc);
    expect(validateDoc(ana.doc, ana.schema).ok).toBe(true);
    const late = new Y.Doc();
    Y.applyUpdate(late, Y.encodeStateAsUpdate(pair.sides[1].ydoc));
    expect(readDoc(late)).toEqual(ana.doc);
    return shape(ana.doc.blocks);
  };
  const resolve = (command: "acceptSuggestion" | "rejectSuggestion"): void => {
    expect(ana.run(command, { suggestion: findBlockSuggestions(ana.doc)[0]!.suggestion }).ok).toBe(true);
  };
  return { ana, ben, type, settled, resolve };
}

describe("text typed in a moved block's former place, while someone else resolves the move", () => {
  it("stays there when the item moved out of a list, and the move is accepted", () => {
    const { ana, ben, type, settled, resolve } = moved(outline, "c", "c-text", "outdent");
    type("typed");
    resolve("acceptSuggestion");
    expect(settled()).toEqual([
      { bullet_list: [{ list_item: ["one"] }, { list_item: ["two", { bullet_list: [{ list_item: ["typed"] }] }] }, { list_item: ["three", { bullet_list: [{ list_item: ["four"] }] }] }] },
      "end",
    ]);
    // It is a line like any other: nothing is pending on it, and both can go on in it.
    expect(findBlockSuggestions(ana.doc)).toEqual([]);
    expect(ben.run("insertText", { text: "!" }).ok).toBe(true);
    expect(JSON.stringify(settled())).toContain("typed!");
  });

  it("stays when the move is rejected or undone", () => {
    for (const end of ["reject", "undo"] as const) {
      const { ana, type, settled, resolve } = moved(outline, "c", "c-text", "outdent");
      type("typed");
      if (end === "reject") resolve("rejectSuggestion");
      else expect(ana.run("undo").ok).toBe(true);
      const text = JSON.stringify(settled());
      for (const word of ["one", "two", "three", "four", "typed"]) expect(text, end).toContain(word);
      expect(findBlockSuggestions(ana.doc)).toEqual([]);
    }
  });

  it("stays when a paragraph moved into a quote, with nothing pending on it", () => {
    const { ana, type, settled, resolve } = moved([p("x", "first"), p("y", "second")], "x", "x", "toggleContainer", { type: "blockquote" });
    type("typed");
    resolve("acceptSuggestion");
    expect(JSON.stringify(settled())).toContain("typed");
    expect(findBlockSuggestions(ana.doc)).toEqual([]);
  });

  it("stays when the accept is undone, and when it is redone, before the text arrives", () => {
    for (const steps of [["undo"], ["undo", "redo"]]) {
      const { ana, type, settled, resolve } = moved(outline, "c", "c-text", "outdent");
      resolve("acceptSuggestion");
      type("typed");
      for (const step of steps) expect(ana.run(step).ok).toBe(true);
      const text = JSON.stringify(settled());
      for (const word of ["one", "two", "three", "four", "typed"]) expect(text, steps.join()).toContain(word);
    }
  });

  it("ends as when the words had arrived before the move is resolved (#1286)", () => {
    const flat = [list("l", item("a", "one"), item("b", "two"), item("c", "five")), p("last", "end")];
    const nested = [list("l", item("a", "one"), item("b", "two", list("n", item("x", "three"))), item("c", "five")), p("last", "end")];
    for (const [blocks, id, command] of [[flat, "b", "indent"], [nested, "b", "indent"], [outline, "c", "outdent"], [outline, "d", "outdent"]] as const) {
      for (const end of ["acceptSuggestion", "rejectSuggestion"] as const) {
        const [heard, unheard] = [true, false].map((isHeard) => {
          const { ben, type, settled, resolve } = moved(blocks, id, `${id}-text`, command);
          type("typed");
          if (isHeard) settled();
          resolve(end);
          const ended = settled();
          // Whoever types goes on in the same place.
          expect(ben.run("splitBlock").ok).toBe(true);
          expect(ben.run("insertText", { text: "more" }).ok).toBe(true);
          return [ended, settled()];
        });
        expect(unheard, `${command} ${id} ${end}`).toEqual(heard);
      }
    }
  });

  it("comes before what goes back after it, whatever the ids are", () => {
    const deep = [list("l", item("a", "one"), item("b", "two", list("n", item("c", "three"), item("d", "four"), item("e", "five"), item("f", "six")))), p("last", "end")];
    const wordsOf = (ended: unknown) => JSON.stringify(ended).match(/three|four|five|six|typed/g);
    // The ids of former places are random, so those of the items are first and last in their order instead.
    for (const prefix of ["0", "zzzzzzzzz"]) {
      const named = JSON.parse(JSON.stringify(deep), (key, value: unknown) => (key === "id" && /^[c-f]/.test(value as string) ? `${prefix}${value as string}` : value)) as Block[];
      const idOf = (id: string) => `${prefix}${id}`;
      for (const [id, words] of [["c", ["three", "typed", "four", "five", "six"]], ["d", ["three", "four", "typed", "five", "six"]]] as const) {
        for (const end of ["reject", "undo"] as const) {
          const { ana, type, settled, resolve } = moved(named, idOf(id), idOf(`${id}-text`), "outdent");
          type("typed");
          if (end === "reject") resolve("rejectSuggestion");
          else expect(ana.run("undo").ok).toBe(true);
          expect(wordsOf(settled()), `${prefix} ${id} ${end}`).toEqual(words);
        }
      }
    }
  });

  it("stays in the middle of the list when an item was indented", () => {
    const { type, settled, resolve } = moved([list("l", item("a", "one"), item("b", "two"), item("c", "five")), p("last", "end")], "b", "b-text", "indent");
    type("typed");
    resolve("acceptSuggestion");
    expect(settled()).toEqual([{ bullet_list: [{ list_item: ["one", { bullet_list: [{ list_item: ["two"] }] }] }, { list_item: ["typed"] }, { list_item: ["five"] }] }, "end"]);
  });

  it("stays when the list is removed on purpose, before the text arrives", () => {
    for (const isAcceptedFirst of [false, true]) {
      const { ana, type, settled, resolve } = moved([list("l", item("a", "one"), item("b", "two"), item("c", "five")), p("last", "end")], "b", "b-text", "indent");
      type("typed");
      expect(ana.run("setSuggesting", { on: false }).ok).toBe(true);
      if (isAcceptedFirst) resolve("acceptSuggestion");
      expect(ana.apply({ ops: [{ type: "remove_block", blockId: "l" }], actor: ana.actor }).ok).toBe(true);
      // Once the move is accepted the line is an item's, and an item without its list shows as a quote.
      expect(settled()).toEqual([isAcceptedFirst ? { blockquote: ["typed"] } : "typed", "end"]);
    }
  });

  it("leaves nothing to see when nobody types there", () => {
    const { settled, resolve } = moved(outline, "c", "c-text", "outdent");
    resolve("acceptSuggestion");
    expect(settled()).toEqual([
      { bullet_list: [{ list_item: ["one"] }, { list_item: ["two"] }, { list_item: ["three", { bullet_list: [{ list_item: ["four"] }] }] }] },
      "end",
    ]);
  });
});
