// Lines whose text is in more than one place, as `readDoc` reads them (#1067). Nothing writes these yet, so the tests
// write the markers themselves, as a join of blocks that are apart will.
import type { Block } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { bindYDoc, readDoc } from "../src/index.ts";
import { holdEmbed } from "../src/segments.ts";
import { paragraph, shown, textOf } from "./support/session.ts";

const five = [paragraph("a", "one"), paragraph("b", "two"), paragraph("c", "three"), paragraph("d", "four"), paragraph("e", "five")];

function docOf(blocks: readonly Block[], textCapacity?: number) {
  const ydoc = new Y.Doc();
  const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {}, ...(textCapacity === undefined ? {} : { textCapacity }) });
  binding.applyOperations(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  return { ydoc, binding };
}

const entry = (ydoc: Y.Doc, id: string) => ydoc.getMap<Y.Map<unknown>>("blocks").get(id)!;

/** Puts a marker for `block` in the text of `into`, after `offset` of its characters (at the end by default). */
function putMarker(ydoc: Y.Doc, block: string, token: string, into: string, offset = Infinity): void {
  const text = ydoc.getMap<Y.Text>("texts").get(entry(ydoc, into).get("text") as string)!;
  let index = 0;
  let at: number | undefined;
  let left = offset;
  for (const { insert } of text.toDelta() as { insert: string | { boundary?: string } }[]) {
    if (typeof insert !== "string") {
      if (at !== undefined && insert.boundary !== undefined) break;
      index += 1;
      if (insert.boundary === entry(ydoc, into).get("boundary")) at = index;
      continue;
    }
    if (at !== undefined) {
      const step = Math.min(left, insert.length);
      at = index + step;
      left -= step;
      if (left === 0) break;
    }
    index += insert.length;
  }
  text.insertEmbed(at!, holdEmbed({ block, token }));
}

/** What a join of `block` into `into` will write when they are apart. */
function joinApart(ydoc: Y.Doc, block: string, into: string, token = `${block}>${into}`): void {
  putMarker(ydoc, block, token, into);
  entry(ydoc, block).set("joinedAt", token);
}

const read = (ydoc: Y.Doc) => shown(readDoc(ydoc, undefined, { showsHeldText: true }).blocks);

describe("a line that holds the text of another", () => {
  it("shows both, and the other has no line of its own", () => {
    const { ydoc } = docOf(five);
    joinApart(ydoc, "d", "a");
    expect(read(ydoc)).toEqual(["a:onefour", "b:two", "c:three", "e:five"]);
  });

  it("shows them as two unless it is asked to, as the editors do for now", () => {
    const { ydoc } = docOf(five);
    joinApart(ydoc, "d", "a");
    expect(shown(readDoc(ydoc).blocks)).toEqual(["a:one", "b:two", "c:three", "d:four", "e:five"]);
  });

  it("shows text from another shared text", () => {
    const { ydoc } = docOf(five, 2);
    expect(ydoc.getMap("texts").size).toBeGreaterThan(1);
    joinApart(ydoc, "e", "a");
    expect(read(ydoc)).toEqual(["a:onefive", "b:two", "c:three", "d:four"]);
  });

  it("keeps the marks of both and makes one run of text that looks the same", () => {
    const { ydoc } = docOf([paragraph("a", "one"), paragraph("b", "two"), { id: "c", type: "paragraph", content: [{ text: "three" }, { text: "bold", marks: [{ type: "bold" }] }] }]);
    joinApart(ydoc, "c", "a");
    expect(readDoc(ydoc, undefined, { showsHeldText: true }).blocks[0]!.content).toEqual([{ text: "onethree" }, { text: "bold", marks: [{ type: "bold" }] }]);
  });

  it("shows three in a row, and gives back the last two together", () => {
    const { ydoc } = docOf(five);
    joinApart(ydoc, "c", "a");
    joinApart(ydoc, "e", "c");
    expect(read(ydoc)).toEqual(["a:onethreefive", "b:two", "d:four"]);
    entry(ydoc, "c").delete("joinedAt");
    expect(read(ydoc)).toEqual(["a:one", "b:two", "c:threefive", "d:four"]);
  });

  it("takes what it holds along when it is split before it", () => {
    const { ydoc, binding } = docOf(five);
    joinApart(ydoc, "d", "a");
    binding.applyOperations([{ type: "split_block", blockId: "a", offset: 1, newBlockId: "n" }]);
    expect(read(ydoc)).toEqual(["a:o", "n:nefour", "b:two", "c:three", "e:five"]);
  });

  it("shows only the first part of a held line that someone else splits", () => {
    const { ydoc, binding } = docOf(five);
    joinApart(ydoc, "d", "a");
    binding.applyOperations([{ type: "split_block", blockId: "d", offset: 2, newBlockId: "n" }]);
    expect(read(ydoc)).toEqual(["a:onefo", "b:two", "c:three", "n:ur", "e:five"]);
  });
});

describe("a held line shows itself", () => {
  it("when the one that holds it is removed", () => {
    const { ydoc, binding } = docOf(five);
    joinApart(ydoc, "d", "a");
    binding.applyOperations([{ type: "remove_block", blockId: "a" }]);
    expect(read(ydoc)).toEqual(["b:two", "c:three", "d:four", "e:five"]);
  });

  it("when its entry names another marker, or none", () => {
    const { ydoc } = docOf(five);
    putMarker(ydoc, "d", "first", "a");
    expect(read(ydoc)).toEqual(["a:one", "b:two", "c:three", "d:four", "e:five"]);
    // Two people join it into different lines: its entry decides.
    joinApart(ydoc, "d", "b", "second");
    expect(read(ydoc)).toEqual(["a:one", "b:twofour", "c:three", "e:five"]);
    entry(ydoc, "d").set("joinedAt", "gone");
    expect(read(ydoc)).toEqual(["a:one", "b:two", "c:three", "d:four", "e:five"]);
  });

  it("when it has the smallest id of lines that hold each other in a ring, or holds itself", () => {
    const { ydoc } = docOf(five);
    joinApart(ydoc, "b", "d");
    joinApart(ydoc, "d", "c");
    joinApart(ydoc, "c", "b");
    joinApart(ydoc, "e", "e");
    expect(read(ydoc)).toEqual(["a:one", "b:twothreefour", "e:five"]);
  });
});

describe("a held line whose holder has no place in the document", () => {
  it("shows itself, with what it holds", () => {
    const { ydoc } = docOf(five);
    joinApart(ydoc, "c", "a");
    joinApart(ydoc, "e", "c");
    entry(ydoc, "a").set("parent", "missing");
    expect(read(ydoc)).toEqual(["b:two", "c:threefive", "d:four"]);
  });

  it("is still shown through a line that has none either but is held by one that does", () => {
    const { ydoc } = docOf(five);
    joinApart(ydoc, "c", "a");
    joinApart(ydoc, "e", "c");
    entry(ydoc, "c").set("parent", "missing");
    expect(read(ydoc)).toEqual(["a:onethreefive", "b:two", "d:four"]);
  });

  it("shows itself in a ring where the smallest has no place", () => {
    const { ydoc } = docOf(five);
    joinApart(ydoc, "b", "d");
    joinApart(ydoc, "d", "b");
    entry(ydoc, "b").set("parent", "missing");
    expect(read(ydoc)).toEqual(["a:one", "c:three", "d:fourtwo", "e:five"]);
  });
});

it("still shows a block stored under a held line", () => {
  const { ydoc } = docOf(five);
  joinApart(ydoc, "d", "a");
  entry(ydoc, "b").set("parent", "d");
  expect(read(ydoc).sort()).toEqual(["a:onefour", "b:two", "c:three", "e:five"]);
});

it("leaves out a held line that was removed", () => {
  const { ydoc, binding } = docOf(five);
  joinApart(ydoc, "d", "a");
  binding.applyOperations([{ type: "remove_block", blockId: "d" }]);
  expect(read(ydoc)).toEqual(["a:one", "b:two", "c:three", "e:five"]);
});

it("shows the text of a line once when two markers with one token hold it, whatever arrived first", () => {
  const { ydoc } = docOf(five, 2);
  joinApart(ydoc, "c", "e", "same");
  putMarker(ydoc, "c", "same", "a");
  const text = read(ydoc).join(" ");
  expect(text.match(/three/g)).toHaveLength(1);
  const again = new Y.Doc();
  // Its shared texts arrive the other way round.
  const texts = ydoc.getMap<Y.Text>("texts");
  again.transact(() => {
    for (const [id, one] of ydoc.getMap<Y.Map<unknown>>("blocks")) again.getMap("blocks").set(id, new Y.Map(Object.entries(one.toJSON())));
    for (const [key, one] of [...texts].reverse()) {
      const copy = new Y.Text();
      again.getMap("texts").set(key, copy);
      copy.applyDelta(one.toDelta());
    }
  });
  expect(read(again)).toEqual(read(ydoc));
});

it("hides a list item whose only line is held elsewhere", () => {
  const item = (id: string, text: string): Block => ({ id: `${id}-item`, type: "list_item", children: [paragraph(id, text)] });
  const { ydoc } = docOf([paragraph("a", "one"), { id: "l", type: "bullet_list", children: [item("x", "two"), item("y", "three")] }]);
  joinApart(ydoc, "y", "a");
  const [a, list] = readDoc(ydoc, undefined, { showsHeldText: true }).blocks;
  expect(textOf(a!)).toBe("onethree");
  expect(list!.children!.map(({ id }) => id)).toEqual(["x-item"]);
});

it("ignores markers for blocks that aren't text, aren't there, or that are malformed", () => {
  const { ydoc } = docOf([...five, { id: "q", type: "blockquote", children: [paragraph("p", "in")] }]);
  joinApart(ydoc, "q", "a");
  putMarker(ydoc, "nobody", "x", "a");
  putMarker(ydoc, "__proto__", "x", "a");
  const text = ydoc.getMap<Y.Text>("texts").get(entry(ydoc, "a").get("text") as string)!;
  for (const holds of [1, null, {}, ["d"]]) text.insertEmbed(1, { end: true, holds, at: 5 } as object);
  entry(ydoc, "d").set("joinedAt", 5);
  expect(read(ydoc)).toEqual(["a:one", "b:two", "c:three", "d:four", "e:five", "q:"]);
});

it("shows every text once, whatever holds what", () => {
  const ids = ["a", "b", "c", "d", "e"];
  const pick = fc.constantFrom(...ids);
  const marker = fc.record({ block: pick, into: pick, token: fc.constantFrom("1", "2"), offset: fc.nat(6), isNamed: fc.boolean() });
  fc.assert(
    fc.property(fc.array(marker, { maxLength: 12 }), fc.subarray(ids, { maxLength: 2 }), fc.constantFrom(2, 128), (markers, removed, capacity) => {
      const { ydoc, binding } = docOf(five, capacity);
      for (const { block, into, token, offset, isNamed } of markers) {
        putMarker(ydoc, block, token, into, offset);
        if (isNamed) entry(ydoc, block).set("joinedAt", token);
      }
      if (removed.length > 0) binding.applyOperations(removed.map((blockId) => ({ type: "remove_block", blockId })));
      const characters = (blocks: readonly Block[]) => [...blocks.map(textOf).join("")].sort().join("");
      expect(characters(readDoc(ydoc, undefined, { showsHeldText: true }).blocks)).toBe(characters(five.filter(({ id }) => !removed.includes(id))));
    }),
    { numRuns: propertyRuns() },
  );
});

it("shows every text that shows without markers, and none twice, whatever is stored under what", () => {
  const ids = ["a", "b", "c", "d", "e"];
  const pick = fc.constantFrom(...ids);
  const lines = ids.map((id) => paragraph(id, id.repeat(3)));
  const marker = fc.record({ block: pick, into: pick, offset: fc.nat(4) });
  const parent = fc.record({ block: pick, parent: fc.constantFrom(...ids, "missing", "$refused", null) });
  fc.assert(
    fc.property(fc.array(marker, { maxLength: 8 }), fc.array(parent, { maxLength: 4 }), (markers, parents) => {
      const { ydoc } = docOf(lines);
      for (const { block, into, offset } of markers) {
        putMarker(ydoc, block, "t", into, offset);
        entry(ydoc, block).set("joinedAt", "t");
      }
      for (const { block, parent } of parents) entry(ydoc, block).set("parent", parent);
      const plain = readDoc(ydoc).blocks.map(textOf).join("");
      const text = readDoc(ydoc, undefined, { showsHeldText: true }).blocks.map(textOf).join("");
      for (const id of ids) {
        const times = text.split(id).length - 1;
        expect(times === 3 || (times === 0 && !plain.includes(id)), `${id} in ${text}, without markers ${plain}`).toBe(true);
      }
    }),
    { numRuns: propertyRuns() },
  );
});

describe("reads hostile markers in linear time:", () => {
  const count = 4_000;
  const many = Array.from({ length: count }, (_, i) => paragraph(`p${i}`, "x"));
  /** All blocks in one shared text, each with the markers `markersOf` gives. Written at once: one by one is slow in itself. */
  const written = (markersOf: (index: number) => readonly string[]): Y.Doc => {
    const ydoc = new Y.Doc();
    ydoc.transact(() => {
      const text = new Y.Text();
      ydoc.getMap("texts").set("0", text);
      text.applyDelta(many.flatMap(({ id }, i) => [{ insert: { block: id, boundary: `b${i}` } }, { insert: "x" }, ...markersOf(i).map((block) => ({ insert: holdEmbed({ block, token: "t" }) })), { insert: { end: true } }]));
      many.forEach(({ id }, i) => ydoc.getMap("blocks").set(id, new Y.Map(Object.entries({ type: "paragraph", attrs: {}, kind: "text", parent: null, order: `a${String(i).padStart(5, "0")}`, text: "0", boundary: `b${i}`, joinedAt: "t" }))));
    });
    return ydoc;
  };

  it.each<[string, (index: number) => readonly string[], number]>([
    ["each line holds the next", (i) => (i + 1 < count ? [`p${i + 1}`] : []), 1],
    ["all in one ring", (i) => [`p${(i + 1) % count}`], 1],
    ["one line holds all others", (i) => (i === 0 ? many.slice(1).map(({ id }) => id) : []), 1],
    ["every line has ten markers for one", () => Array.from({ length: 10 }, () => "p0"), count],
  ])("%s", (_, markersOf, lines) => {
    const ydoc = written(markersOf);
    readDoc(ydoc, undefined, { showsHeldText: true });
    const { ms, value: { blocks } } = timeFastest(() => readDoc(ydoc, undefined, { showsHeldText: true }));
    expect(blocks.length).toBe(lines);
    expect(blocks.map(textOf).join("")).toHaveLength(count);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
