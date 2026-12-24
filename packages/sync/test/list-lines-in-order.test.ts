// Two people split one list item at the same moment. The new items stay in reading order, whatever ids they get (#1043).
import { describe, expect, it } from "vitest";
import { contentText, textBlocks, type Block, type Doc, type Editor } from "@molat/engine";
import { isOrderKey, keyBetween, keyForPlace, keyInGap, longestPlaced, placeIn } from "../src/order-key.ts";
import { Pair } from "./support/editor-pair.ts";

const TEXT = "one two three";

function ok(result: { ok: boolean; error?: { message: string } }): void {
  if (!result.ok) throw new Error(result.error?.message);
}

const item = (id: string, text: string, ...below: Block[]): Block => ({ id: `${id}-item`, type: "list_item", children: [{ id, type: "paragraph", content: [{ text }] }, ...below] });
const list = (id: string, ...children: Block[]): Block => ({ id, type: "bullet_list", children });
const textsOf = (doc: Doc): string[] => [...textBlocks(doc)].map((block) => contentText(block.content ?? []));

function putCaret(editor: Editor, blockId: string, offset: number): void {
  const caret = { blockId, offset };
  ok(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } }));
}

/** Puts lines in the item "p": one Enter when there are none. */
function putLines(editor: Editor, offset: number, lines: readonly string[]): void {
  putCaret(editor, "p", offset);
  ok(lines.length === 0 ? editor.run("splitBlock") : editor.run("insertText", { text: lines.join("\n") }));
}

const asText = (lines: readonly string[]): string => (lines.length === 0 ? "\n" : lines.join("\n"));

function expectSame(pair: Pair): void {
  pair.settle();
  pair.expectEditorsMatch();
  expect(pair.sides[1].editor.doc).toEqual(pair.sides[0].editor.doc);
}

const places = [0, 1, 4, 8, TEXT.length];
/** Each two places, one before the other, and who is at the first. */
const eachTwoPlaces = (check: (first: number, second: number, who: 0 | 1) => void): void => {
  for (const first of places) for (const second of places) if (first < second) for (const who of [0, 1] as const) check(first, second, who);
};

describe("two people split one list item at the same moment", () => {
  it.each([
    ["Enter each", [], []],
    ["Enter before three lines", [], ["d", "e", "f"]],
    ["three lines before Enter", ["a", "b", "c"], []],
    ["three lines each", ["a", "b", "c"], ["d", "e", "f"]],
  ])("%s: the lines are in reading order for both", (_name, before, after) => {
    for (const suggesting of [false, true]) {
      eachTwoPlaces((first, second, who) => {
        const pair = new Pair([list("L", item("p", TEXT), item("z", "last"))]);
        const [one, other] = [pair.sides[who].editor, pair.sides[who === 0 ? 1 : 0].editor];
        if (suggesting) for (const { editor } of pair.sides) ok(editor.run("setSuggesting", { on: true }));
        putLines(one, first, before);
        putLines(other, second, after);
        expectSame(pair);
        const expected = `${TEXT.slice(0, first)}${asText(before)}${TEXT.slice(first, second)}${asText(after)}${TEXT.slice(second)}\nlast`;
        expect(textsOf(one.doc), `${first}, ${second}, ${who}`).toEqual(expected.split("\n"));
      });
    }
  });

  it("several Enters each while apart, in any order: the lines are in reading order for both", () => {
    const text = "ABCDE";
    const places = [0, 1, 2, 3, 4, 5];
    const orders = (count: number): number[][] => (count === 0 ? [[]] : orders(count - 1).flatMap((some) => places.filter((place) => !some.includes(place)).map((place) => [...some, place])));
    /** Presses Enter before the letter at each of these places in turn, wherever that is by then. */
    const pressEnters = (editor: Editor, at: readonly number[]): void => {
      for (const place of at) {
        const letter = text[place - 1];
        const line = letter === undefined ? { id: "p", content: [] } : [...textBlocks(editor.doc)].find((block) => contentText(block.content ?? []).includes(letter))!;
        putCaret(editor, line.id, letter === undefined ? 0 : contentText(line.content ?? []).indexOf(letter) + 1);
        ok(editor.run("splitBlock"));
      }
    };
    let count = 0;
    for (const [ann, ben] of [[2, 1], [1, 2], [2, 2], [3, 1]] as const) for (const first of orders(ann)) for (const second of orders(ben)) {
      if (first.some((place) => second.includes(place)) || (ann + ben === 4 && count++ % 3 !== 0)) continue;
      const pair = new Pair([list("L", item("p", text), item("z", "last"))]);
      pressEnters(pair.sides[0].editor, first);
      pressEnters(pair.sides[1].editor, second);
      expectSame(pair);
      const cuts = [...first, ...second].sort((a, b) => a - b);
      expect(textsOf(pair.sides[0].editor.doc), `${first} and ${second}`).toEqual([...[0, ...cuts].map((from, i) => text.slice(from, cuts[i])), "last"]);
    }
  });

  it("an item that the other person puts after the split one comes after both its parts", () => {
    const added = item("new", "added");
    const ways: Record<string, (editor: Editor) => void> = {
      inserts: (editor) => ok(editor.apply({ ops: [{ type: "insert_block", parentId: "L", index: 1, block: added }], actor: editor.actor })),
      moves: (editor) => ok(editor.apply({ ops: [{ type: "move_block", blockId: "z-item", parentId: "L", index: 1 }], actor: editor.actor })),
      outdents: (editor) => {
        putCaret(editor, "n", 0);
        ok(editor.run("outdent"));
      },
    };
    for (const [way, put] of Object.entries(ways)) for (const lines of [[], ["a", "b", "c"]]) for (const who of [0, 1] as const) {
      const pair = new Pair([list("L", item("p", TEXT, ...(way === "outdents" ? [list("N", item("n", "nested"))] : [])), item("y", "next"), item("z", "last"))]);
      put(pair.sides[who].editor);
      putLines(pair.sides[who === 0 ? 1 : 0].editor, 4, lines);
      expectSame(pair);
      const after = { inserts: ["added", "next", "last"], moves: ["last", "next"], outdents: ["nested", "next", "last"] }[way]!;
      expect(textsOf(pair.sides[0].editor.doc), `${way}, ${lines.length} lines, ${who}`).toEqual([...`${TEXT.slice(0, 4)}${asText(lines)}${TEXT.slice(4)}`.split("\n"), ...after]);
    }
  });

  it("also after an item that was split off before", () => {
    for (const who of [0, 1] as const) for (const follows of [true, false]) {
      const pair = new Pair([list("L", item("p", TEXT), ...(follows ? [item("z", "last")] : []))]);
      const [one, other] = [pair.sides[who].editor, pair.sides[who === 0 ? 1 : 0].editor];
      putLines(one, 4, []);
      pair.settle();
      const second = [...textBlocks(one.doc)][1]!.id;
      ok(one.apply({ ops: [{ type: "insert_block", parentId: "L", index: 2, block: item("new", "added") }], actor: one.actor }));
      putCaret(other, second, 4);
      ok(other.run("splitBlock"));
      expectSame(pair);
      expect(textsOf(one.doc)).toEqual(["one ", "two ", "three", "added", ...(follows ? ["last"] : [])]);
    }
  });

  it("also between items that were split off before", () => {
    eachTwoPlaces((first, second, who) => {
      const pair = new Pair([list("L", item("p", `${TEXT}next`))]);
      putCaret(pair.sides[0].editor, "p", TEXT.length);
      ok(pair.sides[0].editor.run("splitBlock"));
      pair.settle();
      putLines(pair.sides[who].editor, first, []);
      putLines(pair.sides[who === 0 ? 1 : 0].editor, second, []);
      expectSame(pair);
      expect(textsOf(pair.sides[0].editor.doc)).toEqual([TEXT.slice(0, first), TEXT.slice(first, second), TEXT.slice(second), "next"]);
    });
  });

  it("also in an item with a second line and a nested list, which go along with the last new item", () => {
    for (const who of [0, 1] as const) {
      const pair = new Pair([list("L", item("p", "one two", { id: "p2", type: "paragraph", content: [{ text: "three four" }] }, list("N", item("n", "nested"))), item("z", "last"))]);
      const [one, other] = [pair.sides[who].editor, pair.sides[who === 0 ? 1 : 0].editor];
      putCaret(one, "p", 4);
      ok(one.run("splitBlock"));
      putCaret(other, "p2", 2);
      ok(other.run("splitBlock"));
      expectSame(pair);
      expect(textsOf(one.doc).filter((text) => text !== "last").join("").replace("nested", "")).toBe("one twothree four");
    }
  });

  it("then moved, indented and undone, the items are where the person put them", () => {
    const pair = new Pair([list("L", item("p", TEXT), item("z", "last"))]);
    const [ann, ben] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
    putLines(ann, 4, []);
    putLines(ben, 8, []);
    expectSame(pair);
    const lineOf = (text: string): string => [...textBlocks(ann.doc)].find((block) => contentText(block.content ?? []) === text)!.id;
    ok(ann.apply({ ops: [{ type: "move_block", blockId: ann.doc.blocks[0]!.children![2]!.id, parentId: "L", index: 1 }], actor: ann.actor }));
    expectSame(pair);
    expect(textsOf(ben.doc)).toEqual(["one ", "three", "two ", "last"]);
    putCaret(ben, lineOf("two "), 0);
    ok(ben.run("indent"));
    expectSame(pair);
    expect(textsOf(ann.doc)).toEqual(["one ", "three", "two ", "last"]);
    ok(ann.run("undo"));
    expectSame(pair);
    expect(textsOf(ben.doc).join("").length).toBe(`${TEXT}last`.length);
  });

  it("keeps keys short through 1,000 Enters at one place", () => {
    const pair = new Pair([list("L", item("p", "abc"), item("z", "last"))]);
    const { editor, ydoc } = pair.sides[0];
    for (let i = 0; i < 1000; i++) putLines(editor, 3, []);
    const keys = [...ydoc.getMap<{ get(name: string): unknown }>("blocks").values()].map((entry) => String(entry.get("order")));
    expect(keys.every(isOrderKey)).toBe(true);
    // Past the longest one made for a place, they grow as any others do: up to 1 in about 5 inserts.
    expect(Math.max(...keys.map((key) => key.length))).toBeLessThan(longestPlaced + 1000 / 5);
  });
});

describe("keyForPlace", () => {
  const offsets = [0, 1, 9, 10, 35, 36, 61, 62, 63, 3843, 3844, 1_000_000];
  it.each([
    ["at the end", "a0", null],
    ["between two", "a0", "a1"],
    ["before one made for the first place", "a0", keyForPlace("a1", null, [0, 0])],
    ["before one made for a later place", "a0V", keyForPlace("a1", null, [2, 700])],
  ])("sorts by place, %s", (_name, before, after) => {
    const key = keyBetween(before, after);
    const keys = [0, 1, 62].flatMap((line) => offsets.map((offset) => keyForPlace(key, after, [line, offset])));
    for (const [i, each] of keys.entries()) {
      expect(isOrderKey(each)).toBe(true);
      expect(each > (i === 0 ? before : keys[i - 1]!)).toBe(true);
      if (after !== null) expect(each < after, `${each} ${after}`).toBe(true);
    }
  });
});

describe("placeIn", () => {
  it("reads the place back from a key that keyForPlace made", () => {
    for (const [before, after] of [["a0", null], ["a0", "a1"], ["a0V", "a1"], ["b12", null], ["Zz", "a0"]] as const) {
      for (const line of [0, 1, 62]) for (const offset of [0, 9, 61, 62, 3844, 1_000_000]) {
        const key = keyForPlace(keyBetween(before, after), after, [line, offset]);
        const place = placeIn(key)!;
        expect(place.place).toEqual([line, offset]);
        expect(keyInGap(place.gap, [line, offset], before, after)).toBe(key);
        // Others for the same place go right before or after it, before those for the next.
        const next = keyInGap(place.gap, [line, offset + 1], before, after)!;
        const later = keyInGap(place.gap, [line, offset], key, after)!;
        const earlier = keyInGap(place.gap, [line, offset], before, key)!;
        expect([earlier, key, later, next]).toEqual([earlier, key, later, next].sort());
        expect(new Set([earlier, key, later, next]).size).toBe(4);
        // A gap's own key can end like a place: then only the first key for a place tells them apart.
        if (before !== "a0V") expect([placeIn(earlier), placeIn(later)]).toEqual([place, place]);
        expect(keyInGap(place.gap, [line, offset], next, after)).toBe(null);
      }
    }
  });

  it.each(["", "V", "a0", "a0V", "a0a0a", "a0a0aV", "a1a!a0V", "a1z0V", `a1a0a${"z".repeat(5000)}V`, "a1i~~~~~~~~~a0V"])("says that %j has none, or gives numbers that make a key", (key) => {
    const place = placeIn(key);
    if (place) expect(isOrderKey(keyInGap(place.gap, place.place, "a0", null) ?? "a0")).toBe(true);
  });
});
