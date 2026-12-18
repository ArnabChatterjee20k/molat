import type { Block, Doc } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { mergeByBlock } from "../src/merge-blocks.ts";

const para = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const doc = (...blocks: Block[]): Doc => ({ blocks });
const texts = (merged: Doc): string[] => merged.blocks.map((block) => (block.content?.[0] as { text: string } | undefined)?.text ?? block.id);
const merge = (base: Doc, ours: Doc, theirs: Doc) => {
  const result = mergeByBlock(base, ours, theirs);
  if (result === null) throw new Error("expected a merge");
  return result;
};

const base = doc(para("a", "alpha"), para("b", "beta"), para("c", "gamma"));

describe("blocks only one side touched", () => {
  test("a change on each side to a different block keeps both", () => {
    const result = merge(base, doc(para("a", "alpha ours"), para("b", "beta"), para("c", "gamma")), doc(para("a", "alpha"), para("b", "beta"), para("c", "gamma theirs")));
    expect(texts(result.doc)).toEqual(["alpha ours", "beta", "gamma theirs"]);
    expect(result.conflicts).toEqual([]);
  });

  test("when ours is unchanged the result is theirs, and when theirs is unchanged it is ours", () => {
    const changed = doc(para("a", "alpha"), para("b", "beta changed"), para("c", "gamma"));
    expect(merge(base, base, changed).doc).toEqual(changed);
    expect(merge(base, changed, base).doc).toEqual(changed);
  });

  test("blocks added on each side go after the block they followed", () => {
    const ours = doc(para("a", "alpha"), para("x", "ours new"), para("b", "beta"), para("c", "gamma"));
    const theirs = doc(para("a", "alpha"), para("b", "beta"), para("c", "gamma"), para("y", "theirs new"));
    expect(texts(merge(base, ours, theirs).doc)).toEqual(["alpha", "ours new", "beta", "gamma", "theirs new"]);
    expect(texts(merge(base, theirs, ours).doc)).toEqual(["alpha", "ours new", "beta", "gamma", "theirs new"]);
  });

  test("a block added first on one side goes first", () => {
    const theirs = doc(para("y", "theirs first"), ...base.blocks);
    expect(texts(merge(base, doc(para("a", "alpha ours"), ...base.blocks.slice(1)), theirs).doc)).toEqual(["theirs first", "alpha ours", "beta", "gamma"]);
  });

  test("a deletion on one side goes through when the other side left the block alone", () => {
    const withoutB = doc(para("a", "alpha"), para("c", "gamma"));
    const result = merge(base, withoutB, doc(para("a", "alpha theirs"), para("b", "beta"), para("c", "gamma")));
    expect(texts(result.doc)).toEqual(["alpha theirs", "gamma"]);
    expect(result.conflicts).toEqual([]);
    expect(texts(merge(base, base, withoutB).doc)).toEqual(["alpha", "gamma"]);
  });

  test("a block both sides deleted, or both added the same way, appears once or not at all", () => {
    const withoutB = doc(para("a", "alpha"), para("c", "gamma"));
    expect(texts(merge(base, withoutB, withoutB).doc)).toEqual(["alpha", "gamma"]);
    const withX = doc(...base.blocks, para("x", "same"));
    expect(texts(merge(base, withX, withX).doc)).toEqual(["alpha", "beta", "gamma", "same"]);
  });

  test("the same change on both sides is no conflict", () => {
    const edited = doc(para("a", "alpha edited"), para("b", "beta"), para("c", "gamma"));
    const result = merge(base, edited, edited);
    expect(result.doc).toEqual(edited);
    expect(result.conflicts).toEqual([]);
  });

  test("the order of a block's keys doesn't make it changed", () => {
    const heading = (attrs: Block["attrs"]): Block => ({ id: "h", type: "heading", ...(attrs ? { attrs } : {}), content: [{ text: "Title" }] });
    const start = doc(heading({ level: 1, anchor: "t" }), para("b", "beta"));
    const reordered = doc(heading({ anchor: "t", level: 1 }), para("b", "beta ours"));
    const result = merge(start, reordered, doc(heading({ level: 1, anchor: "t" }), para("b", "beta"), para("z", "theirs")));
    expect(result.conflicts).toEqual([]);
    expect(texts(result.doc)).toEqual(["Title", "beta ours", "theirs"]);
  });

  test("a side that moved blocks decides their order, with the other side's edits and additions", () => {
    const moved = doc(para("c", "gamma"), para("a", "alpha"), para("b", "beta"));
    const edited = doc(para("a", "alpha"), para("b", "beta edited"), para("c", "gamma"), para("n", "new"));
    expect(texts(merge(base, edited, moved).doc)).toEqual(["gamma", "new", "alpha", "beta edited"]);
    expect(texts(merge(base, moved, edited).doc)).toEqual(["gamma", "new", "alpha", "beta edited"]);
  });

  test("two different reorderings can't be merged", () => {
    expect(mergeByBlock(base, doc(base.blocks[2]!, base.blocks[0]!, base.blocks[1]!), doc(base.blocks[1]!, base.blocks[2]!, base.blocks[0]!))).toBeNull();
  });

  test("ids that are names of built-in properties are ordinary ids", () => {
    const start = doc(para("constructor", "one"), para("__proto__", "two"));
    const result = merge(start, doc(para("constructor", "one ours"), para("__proto__", "two")), doc(para("constructor", "one"), para("__proto__", "two theirs")));
    expect(texts(result.doc)).toEqual(["one ours", "two theirs"]);
  });
});

describe("blocks both sides touched", () => {
  const ours = doc(para("a", "alpha ours"), para("b", "beta"), para("c", "gamma"));
  const theirs = doc(para("a", "alpha theirs"), para("b", "beta"), para("c", "gamma"));

  test("a block changed differently on both sides keeps theirs in place and ours as a copy right after it, and is reported", () => {
    const result = merge(base, ours, theirs);
    expect(texts(result.doc)).toEqual(["alpha theirs", "alpha ours", "beta", "gamma"]);
    expect(result.conflicts).toEqual([{ blockId: "a", kind: "edited-on-both-sides", ourCopyId: result.doc.blocks[1]!.id }]);
    expect(result.doc.blocks[1]!.id).not.toBe("a");
  });

  test("the result depends only on the three documents", () => {
    expect(merge(base, ours, theirs)).toEqual(merge(base, ours, theirs));
  });

  test("a block both sides added with different text is a conflict too", () => {
    const result = merge(base, doc(...base.blocks, para("x", "ours")), doc(...base.blocks, para("x", "theirs")));
    expect(texts(result.doc)).toEqual(["alpha", "beta", "gamma", "theirs", "ours"]);
    expect(result.conflicts.map((conflict) => conflict.kind)).toEqual(["edited-on-both-sides"]);
  });

  test("a block one side edited and the other deleted stays, whichever side edited it", () => {
    const withoutA = doc(para("b", "beta"), para("c", "gamma"));
    const editedOurs = merge(base, ours, withoutA);
    expect(texts(editedOurs.doc)).toEqual(["alpha ours", "beta", "gamma"]);
    expect(editedOurs.conflicts).toEqual([{ blockId: "a", kind: "edited-and-deleted", keptSide: "ours" }]);
    const editedTheirs = merge(base, withoutA, theirs);
    expect(texts(editedTheirs.doc)).toEqual(["alpha theirs", "beta", "gamma"]);
    expect(editedTheirs.conflicts).toEqual([{ blockId: "a", kind: "edited-and-deleted", keptSide: "theirs" }]);
  });

  test("the copy of a container gets new ids all the way down, so ids stay unique", () => {
    const list = (text: string): Block => ({ id: "l", type: "bulleted_list", children: [{ id: "i", type: "list_item", children: [para("p", text)] }] });
    const result = merge(doc(list("one")), doc(list("ours")), doc(list("theirs")));
    const ids: string[] = [];
    const collect = (blocks: readonly Block[]): void => blocks.forEach((block) => (ids.push(block.id), collect(block.children ?? [])));
    collect(result.doc.blocks);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    expect(JSON.stringify(result.doc.blocks[1])).toContain("ours");
    expect(JSON.stringify(result.doc.blocks[0])).toContain("theirs");
  });

  test("copies of blocks that share a long id prefix get distinct ids, and avoid ids already in use", () => {
    const prefix = "p".repeat(60);
    const blocks = (text: string) => Array.from({ length: 3 }, (_, index) => para(`${prefix}${index}`, text));
    const result = merge(doc(...blocks("base")), doc(...blocks("ours"), para(`${"p".repeat(50)}-m1`, "taken")), doc(...blocks("theirs")));
    const ids = result.doc.blocks.map((block) => block.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(7);
  });
});

describe("documents that can't be merged", () => {
  test("a repeated id in any of the three", () => {
    const repeated = doc(para("a", "one"), para("a", "two"));
    expect(mergeByBlock(repeated, base, base)).toBeNull();
    expect(mergeByBlock(base, repeated, base)).toBeNull();
    expect(mergeByBlock(base, base, repeated)).toBeNull();
  });

  test("an id used by a nested block and a top-level block of the result", () => {
    const nested = doc({ id: "l", type: "bulleted_list", children: [para("a", "inside")] });
    expect(mergeByBlock(doc(para("a", "alpha")), doc(para("a", "alpha ours")), nested)).toBeNull();
  });

  test("a block that JSON can't write", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(mergeByBlock(base, doc({ id: "a", type: "paragraph", attrs: cyclic as never }), base)).toBeNull();
  });
});

describe("hostile documents", () => {
  const nestedBlocks = (depth: number): Block => {
    let block: Block = para("leaf", "x");
    for (let level = 0; level < depth; level++) block = { id: `n${level}`, type: "blockquote", children: [block] };
    return block;
  };

  function within(run: () => unknown): void {
    run();
    const { ms } = timeFastest(run);
    expect(ms).toBeLessThan(timeBudgetMs());
  }

  test("a file's worth of blocks, every one changed on both sides", () => {
    const count = 8000;
    const make = (text: string): Doc => doc(...Array.from({ length: count }, (_, index) => para(`b${index}`, `${text} ${index}`)));
    within(() => expect(merge(make("base"), make("ours"), make("theirs")).conflicts).toHaveLength(count));
  });

  test("many copies whose ids start the same and whose next free ids are taken", () => {
    const count = 8000;
    const stem = "s".repeat(60);
    const make = (text: string): Doc => doc(...Array.from({ length: count }, (_, index) => para(`${stem}${index}`, text)));
    const taken = Array.from({ length: count }, (_, index) => para(`${"s".repeat(50)}-m${index + 1}`, "taken"));
    within(() => expect(merge(make("base"), doc(...make("ours").blocks, ...taken), make("theirs")).conflicts).toHaveLength(count));
  });

  test("more blocks than a merge takes", () => {
    const huge = doc(...Array.from({ length: 100_001 }, (_, index) => para(`b${index}`, "x")));
    within(() => expect(mergeByBlock(huge, huge, huge)).toBeNull());
  });

  test("nesting past the depth limit", () => {
    const deep = doc(nestedBlocks(20_000));
    within(() => expect(mergeByBlock(deep, deep, deep)).toBeNull());
  });
});
