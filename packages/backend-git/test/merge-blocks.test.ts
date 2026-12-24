import { defaultSchemaSpec, tableGrid, type Block, type Doc } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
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

describe("inside lists and tables", () => {
  test("a block one side deleted and the other has in another container is a conflict, and stays", () => {
    const item = (id: string): Block => ({ id, type: "list_item", children: [para(`${id}p`, id)] });
    const list = (id: string, ...items: string[]): Block => ({ id, type: "bullet_list", children: items.map(item) });
    const both = doc(para("a", "alpha"), list("l", "one", "two"));
    const deleted = doc(para("a", "alpha"));
    const inAnotherList = doc(para("a", "alpha"), list("n", "new", "one", "two"));
    expect(merge(both, deleted, inAnotherList)).toEqual({ doc: inAnotherList, conflicts: [{ blockId: "n", kind: "edited-and-deleted", keptSide: "theirs" }] });
    expect(merge(both, inAnotherList, deleted)).toEqual({ doc: inAnotherList, conflicts: [{ blockId: "n", kind: "edited-and-deleted", keptSide: "ours" }] });
    // Moved by one side only, or deleted by both, it is no conflict.
    expect(merge(both, both, inAnotherList)).toEqual({ doc: inAnotherList, conflicts: [] });
    expect(merge(both, deleted, deleted)).toEqual({ doc: deleted, conflicts: [] });
  });

  const item = (id: string, text: string): Block => ({ id, type: "list_item", children: [para(`${id}-p`, text)] });
  const list = (...items: Block[]): Block => ({ id: "l", type: "bullet_list", children: items });
  const cell = (id: string, text: string): Block => ({ id, type: "table_cell", children: [para(`${id}-p`, text)] });
  const row = (id: string, ...cells: Block[]): Block => ({ id, type: "table_row", children: cells });
  const column = (id: string): Block => ({ id, type: "table_column" });
  const table = (...children: Block[]): Block => ({ id: "t", type: "table", children });
  /** Every paragraph's text, in document order. */
  const allTexts = (merged: Doc): string[] => {
    const found: string[] = [];
    const walk = (blocks: readonly Block[]): void => {
      for (const block of blocks) {
        if (block.type === "paragraph") found.push((block.content?.[0] as { text: string }).text);
        walk(block.children ?? []);
      }
    };
    walk(merged.blocks);
    return found;
  };
  const listBase = doc(para("a", "alpha"), list(item("i1", "one"), item("i2", "two"), item("i3", "three")));
  const grid = (cellTexts: readonly string[], ...extraRows: Block[]): Doc =>
    doc(table(column("c1"), column("c2"), row("r1", cell("r1c1", cellTexts[0]!), cell("r1c2", cellTexts[1]!)), row("r2", cell("r2c1", cellTexts[2]!), cell("r2c2", cellTexts[3]!)), ...extraRows));
  const gridBase = grid(["a1", "b1", "a2", "b2"]);

  test("a different item changed on each side merges cleanly", () => {
    const ours = doc(para("a", "alpha"), list(item("i1", "one ours"), item("i2", "two"), item("i3", "three")));
    const theirs = doc(para("a", "alpha"), list(item("i1", "one"), item("i2", "two"), item("i3", "three theirs")));
    const result = merge(listBase, ours, theirs);
    expect(result.conflicts).toEqual([]);
    expect(allTexts(result.doc)).toEqual(["alpha", "one ours", "two", "three theirs"]);
    expect(merge(listBase, theirs, ours).doc).toEqual(result.doc);
  });

  test("an item changed on one side and items added, deleted or moved on the other merge cleanly", () => {
    const edited = doc(para("a", "alpha"), list(item("i1", "one"), item("i2", "two edited"), item("i3", "three")));
    const restructured = doc(para("a", "alpha"), list(item("i3", "three"), item("i2", "two"), item("i4", "four")));
    for (const [ours, theirs] of [[edited, restructured], [restructured, edited]] as const) {
      const result = merge(listBase, ours, theirs);
      expect(result.conflicts).toEqual([]);
      expect(allTexts(result.doc)).toEqual(["alpha", "three", "two edited", "four"]);
    }
  });

  test("the list's own attrs from one side and an item from the other both stay", () => {
    const ordered = (items: Block[], start: number): Doc => doc({ id: "l", type: "ordered_list", attrs: { start }, children: items });
    const start = ordered([item("i1", "one"), item("i2", "two")], 1);
    const result = merge(start, ordered([item("i1", "one"), item("i2", "two")], 5), ordered([item("i1", "one theirs"), item("i2", "two")], 1));
    expect(result.conflicts).toEqual([]);
    expect(result.doc.blocks[0]!.attrs).toEqual({ start: 5 });
    expect(allTexts(result.doc)).toEqual(["one theirs", "two"]);
  });

  test("a different item of a nested list changed on each side merges cleanly", () => {
    const nested = (a: string, b: string): Doc => doc(list({ id: "i1", type: "list_item", children: [para("i1-p", "outer"), { id: "n", type: "bullet_list", children: [item("n1", a), item("n2", b)] }] }));
    const result = merge(nested("x", "y"), nested("x ours", "y"), nested("x", "y theirs"));
    expect(result.conflicts).toEqual([]);
    expect(allTexts(result.doc)).toEqual(["outer", "x ours", "y theirs"]);
  });

  test("the same item changed differently on both sides is a block conflict of the list, and no text is lost", () => {
    const ours = doc(para("a", "alpha"), list(item("i1", "one"), item("i2", "two ours"), item("i3", "three")));
    const theirs = doc(para("a", "alpha"), list(item("i1", "one"), item("i2", "two theirs"), item("i3", "three")));
    const result = merge(listBase, ours, theirs);
    expect(result.conflicts).toEqual([{ blockId: "l", kind: "edited-on-both-sides", ourCopyId: result.doc.blocks[2]!.id }]);
    expect(allTexts(result.doc)).toEqual(["alpha", "one", "two theirs", "three", "one", "two ours", "three"]);
  });

  test("an item deleted on one side and changed on the other is a conflict, and the change is kept", () => {
    const withoutTwo = doc(para("a", "alpha"), list(item("i1", "one"), item("i3", "three")));
    const twoChanged = doc(para("a", "alpha"), list(item("i1", "one"), item("i2", "two changed"), item("i3", "three")));
    for (const [ours, theirs] of [[withoutTwo, twoChanged], [twoChanged, withoutTwo]] as const) {
      const result = merge(listBase, ours, theirs);
      expect(result.conflicts.map((conflict) => conflict.blockId)).toEqual(["l"]);
      expect(allTexts(result.doc)).toContain("two changed");
    }
  });

  const items = (...found: Block[]): Doc => doc(para("a", "alpha"), list(...found));
  const [one, two, three] = [item("i1", "one"), item("i2", "two"), item("i3", "three")];

  test("items added to the same list on both sides are all kept, each after the item it followed", () => {
    const ours = items(one, two, three, item("x", "ours last"));
    const theirs = items(item("y", "theirs first"), one, item("z", "theirs second"), two, three);
    for (const sides of [[ours, theirs], [theirs, ours]] as const) {
      const result = merge(listBase, ...sides);
      expect(result.conflicts).toEqual([]);
      expect(allTexts(result.doc)).toEqual(["alpha", "theirs first", "one", "theirs second", "two", "three", "ours last"]);
    }
  });

  test("items both sides added at the same place stay together, one side's after the other's", () => {
    const result = merge(listBase, items(one, two, three, item("x1", "ours 1"), item("x2", "ours 2")), items(one, two, three, item("y1", "theirs 1"), item("y2", "theirs 2")));
    expect(result.conflicts).toEqual([]);
    expect(allTexts(result.doc)).toEqual(["alpha", "one", "two", "three", "theirs 1", "theirs 2", "ours 1", "ours 2"]);
  });

  test("an item added on one side, one deleted and one changed on the other all go through", () => {
    const result = merge(listBase, items(one, item("x", "ours new"), two, three), items(item("i1", "one theirs"), two, item("y", "theirs new")));
    expect(result.conflicts).toEqual([]);
    expect(allTexts(result.doc)).toEqual(["alpha", "one theirs", "ours new", "two", "theirs new"]);
  });

  test("items moved on one side and added on the other merge; moved differently on both sides is a conflict", () => {
    const moved = items(three, one, two);
    expect(allTexts(merge(listBase, moved, items(one, two, three, item("y", "theirs new"))).doc)).toEqual(["alpha", "three", "theirs new", "one", "two"]);
    const result = merge(listBase, moved, items(two, one, three));
    expect(result.conflicts.map((conflict) => conflict.blockId)).toEqual(["l"]);
  });

  test("lists that still conflict when both sides change their items", () => {
    const added = items(one, two, three, item("x", "ours new"));
    const cases: readonly (readonly [string, Doc, Doc, readonly string[]])[] = [
      ["an item changed on one side and deleted on the other", items(one, item("i2", "two ours"), three, item("x", "ours new")), items(one, three, item("y", "theirs new")), ["two ours", "ours new", "theirs new"]],
      ["the same new id with other text", added, items(item("x", "theirs new"), one, two, three), ["ours new", "theirs new"]],
      ["every item deleted, some by each side", items(one), items(two, three), []],
    ];
    for (const [name, ours, theirs, kept] of cases) {
      const result = merge(listBase, ours, theirs);
      expect(result.conflicts.map((conflict) => conflict.blockId), name).toEqual(["l"]);
      expect(allTexts(result.doc), name).toEqual(expect.arrayContaining([...kept]));
    }
  });

  test("a list one side made another kind doesn't take in items of the old kind", () => {
    const listOf = (type: string, itemType: string, ...ids: string[]): Block => ({ id: "l", type, children: ids.map((id) => ({ id, type: itemType, children: [para(`${id}p`, id)] })) });
    const [base, theirs] = [doc(listOf("bullet_list", "list_item", "a", "b")), doc(listOf("bullet_list", "list_item", "a", "b", "theirs"))];
    for (const ids of [["a", "b", "ours"], ["a", "b"]]) {
      const merged = mergeByBlock(base, doc(listOf("task_list", "task_item", ...ids)), theirs)!;
      expect(merged.conflicts).toMatchObject([{ blockId: "l", kind: "edited-on-both-sides" }]);
      for (const block of merged.doc.blocks) expect(new Set(block.children!.map(({ type }) => type)).size).toBe(1);
    }
  });

  test("only blocks the schema calls lists take additions from both sides", () => {
    const quote = (...children: Block[]): Doc => doc({ id: "q", type: "blockquote", children });
    const [p, x, y] = [para("p", "said"), para("x", "ours"), para("y", "theirs")];
    expect(merge(quote(p), quote(p, x), quote(y, p)).conflicts).toHaveLength(1);
    const schema = { ...defaultSchemaSpec, blocks: { ...defaultSchemaSpec.blocks, bullet_list: { ...defaultSchemaSpec.blocks.bullet_list!, list: false } } };
    expect(mergeByBlock(listBase, items(one, two, three, item("x", "ours")), items(item("y", "theirs"), one, two, three), schema)!.conflicts).toHaveLength(1);
  });

  test("whatever both sides do to one list, no new or changed text is lost and no id repeats", () => {
    const edits = fc.array(fc.record({ kind: fc.constantFrom("add", "delete", "change", "move"), at: fc.nat(8), to: fc.nat(8) }), { maxLength: 6 });
    const edited = (side: string, steps: readonly { kind: string; at: number; to: number }[]): Doc => {
      const found = [one, two, three, item("i4", "four")];
      steps.forEach(({ kind, at, to }, step) => {
        const index = at % (found.length + 1);
        if (kind === "add") found.splice(index, 0, item(`${side}${step}`, `${side} new ${step}`));
        else if (index === found.length) return;
        else if (kind === "delete") found.splice(index, 1);
        else if (kind === "change") found[index] = item(found[index]!.id, `${side} change ${step}`);
        else found.splice(to % (found.length + 1), 0, ...found.splice(index, 1));
      });
      return items(...found);
    };
    fc.assert(
      fc.property(edits, edits, (ourSteps, theirSteps) => {
        const [ours, theirs] = [edited("ours", ourSteps), edited("theirs", theirSteps)];
        const { doc: merged } = merge(edited("", []), ours, theirs);
        const shown = allTexts(merged);
        for (const text of [...allTexts(ours), ...allTexts(theirs)]) if (/ours|theirs/.test(text)) expect(shown).toContain(text);
        const ids = merged.blocks.flatMap((block) => [block.id, ...(block.children ?? []).map((child) => child.id)]);
        expect(new Set(ids).size).toBe(ids.length);
      }),
      { numRuns: propertyRuns() },
    );
  });

  test("the list's own attrs changed differently on both sides are a conflict", () => {
    const ordered = (start: number, text: string): Doc => doc({ id: "l", type: "ordered_list", attrs: { start }, children: [item("i1", text)] });
    expect(merge(ordered(1, "one"), ordered(2, "one ours"), ordered(3, "one")).conflicts.map((conflict) => conflict.blockId)).toEqual(["l"]);
  });

  test("a different cell changed on each side merges cleanly; the same cell is a conflict", () => {
    const clean = merge(gridBase, grid(["a1 ours", "b1", "a2", "b2"]), grid(["a1", "b1", "a2", "b2 theirs"]));
    expect(clean.conflicts).toEqual([]);
    expect(allTexts(clean.doc)).toEqual(["a1 ours", "b1", "a2", "b2 theirs"]);
    const sameCell = merge(gridBase, grid(["a1", "b1 ours", "a2", "b2"]), grid(["a1", "b1 theirs", "a2", "b2"]));
    expect(sameCell.conflicts.map((conflict) => conflict.blockId)).toEqual(["t"]);
    expect(allTexts(sameCell.doc)).toEqual(expect.arrayContaining(["b1 ours", "b1 theirs"]));
  });

  test("a row added on one side and a cell changed on the other merge cleanly", () => {
    const result = merge(gridBase, grid(["a1", "b1", "a2", "b2"], row("r3", cell("r3c1", "a3"), cell("r3c2", "b3"))), grid(["a1", "b1", "a2 theirs", "b2"]));
    expect(result.conflicts).toEqual([]);
    expect(allTexts(result.doc)).toEqual(["a1", "b1", "a2 theirs", "b2", "a3", "b3"]);
  });

  test("a column added on one side and a row added on the other are a conflict, so the grid can't come out ragged", () => {
    const withColumn = doc(table(column("c1"), column("c2"), column("c3"), row("r1", cell("r1c1", "a1"), cell("r1c2", "b1"), cell("r1c3", "c1")), row("r2", cell("r2c1", "a2"), cell("r2c2", "b2"), cell("r2c3", "c2"))));
    const withRow = grid(["a1", "b1", "a2", "b2"], row("r3", cell("r3c1", "a3"), cell("r3c2", "b3")));
    const result = merge(gridBase, withColumn, withRow);
    expect(result.conflicts.map((conflict) => conflict.blockId)).toEqual(["t"]);
    expect(allTexts(result.doc)).toEqual(expect.arrayContaining(["c1", "c2", "a3", "b3"]));
  });

  /** A cell that names its column, with spans when given. */
  const placed = (id: string, text: string, columnId: string, spans: Readonly<Record<string, number>> = {}): Block => ({
    id,
    type: "table_cell",
    attrs: { column: columnId, ...spans },
    children: [para(`${id}-p`, text)],
  });
  const tableOf = (merged: Doc): Block => {
    const found = merged.blocks.find((block) => block.id === "t");
    if (found === undefined) throw new Error("expected the table");
    return found;
  };

  test("a rowspan changed on one side and a row added inside the span on the other are a conflict, with both texts kept", () => {
    const spanned = doc(table(column("c1"), column("c2"), row("r1", { ...cell("r1c1", "a1"), attrs: { rowspan: 2 } }, cell("r1c2", "b1")), row("r2", cell("r2c2", "b2"))));
    const withRow = grid(["a1", "b1", "a2", "b2"]);
    const rows = withRow.blocks[0]!.children!;
    const inserted = doc(table(...rows.slice(0, 3), row("rx", cell("rxc1", "x1"), cell("rxc2", "x2")), rows[3]!));
    for (const [ours, theirs] of [[spanned, inserted], [inserted, spanned]] as const) {
      const result = merge(gridBase, ours, theirs);
      expect(result.conflicts.map((conflict) => conflict.blockId)).toEqual(["t"]);
      expect(allTexts(result.doc)).toEqual(expect.arrayContaining(["a1", "b1", "a2", "b2", "x1", "x2"]));
    }
  });

  test("a colspan changed on one side and columns moved on the other are a conflict", () => {
    const anchored = (columns: readonly string[], firstRow: Block): Doc =>
      doc(table(...columns.map(column), firstRow, row("r2", placed("r2c1", "a2", "c1"), placed("r2c2", "b2", "c2"))));
    const start = anchored(["c1", "c2"], row("r1", placed("r1c1", "a1", "c1"), placed("r1c2", "b1", "c2")));
    const widened = anchored(["c1", "c2"], row("r1", placed("r1c1", "a1", "c1", { colspan: 2 })));
    const moved = anchored(["c2", "c1"], row("r1", placed("r1c1", "a1", "c1"), placed("r1c2", "b1", "c2")));
    for (const [ours, theirs] of [[widened, moved], [moved, widened]] as const) {
      const result = merge(start, ours, theirs);
      expect(result.conflicts.map((conflict) => conflict.blockId)).toEqual(["t"]);
      expect(allTexts(result.doc)).toEqual(expect.arrayContaining(["a1", "b1", "a2", "b2"]));
    }
  });

  test("a span changed on one side and another cell's text on the other merge cleanly", () => {
    const spanned = doc(table(column("c1"), column("c2"), row("r1", { ...cell("r1c1", "a1"), attrs: { rowspan: 2 } }, cell("r1c2", "b1")), row("r2", cell("r2c2", "b2"))));
    const edited = grid(["a1", "b1 theirs", "a2", "b2"]);
    const result = merge(gridBase, spanned, edited);
    expect(result.conflicts).toEqual([]);
    expect(allTexts(result.doc)).toEqual(["a1", "b1 theirs", "b2"]);
    expect(tableOf(result.doc).children![2]!.children![0]!.attrs).toEqual({ rowspan: 2 });
  });

  test("our copy of a table changed on both sides has its cells in its own columns", () => {
    const both = (text: string): Doc => doc(table(column("c1"), column("c2"), row("r1", placed("r1c1", text, "c1", { rowspan: 2 }), placed("r1c2", "b1", "c2")), row("r2", { ...placed("r2c2", "b2", "c2"), type: "table_header" })));
    const result = merge(both("a"), both("a ours"), both("a theirs"));
    expect(result.conflicts).toMatchObject([{ blockId: "t", kind: "edited-on-both-sides" }]);
    const copy = result.doc.blocks.find((block) => block.id === result.conflicts[0]!.ourCopyId)!;
    for (const one of [tableOf(result.doc), copy]) {
      const grid = tableGrid(one);
      expect(grid.ok && grid.value.problems).toEqual([]);
      expect(grid.ok && grid.value.columnCount).toBe(2);
    }
  });

  test("a merged table with a grid problem neither side had is a conflict", () => {
    // Each side changes spans in different rows, so no rows or columns change and no block is changed on both sides,
    // but together the two spans cover the same slot and leave the slot below it empty.
    const three = (first: Block, second: Block, third: Block): Doc => doc(table(column("c1"), column("c2"), first, second, third));
    const r0 = (rowspan?: number) => row("r0", placed("r0c1", "a0", "c1", rowspan === undefined ? {} : { rowspan }), placed("r0c2", "b0", "c2"));
    const r1 = (rowspan?: number) => row("r1", placed("r1c1", "a1", "c1", rowspan === undefined ? {} : { rowspan }), placed("r1c2", "b1", "c2"));
    const r2 = row("r2", placed("r2c1", "a2", "c1"), placed("r2c2", "b2", "c2"));
    const start = three(r0(), r1(), r2);
    const lower = three(r0(), r1(2), row("r2", placed("r2c2", "b2", "c2")));
    const upper = three(r0(2), r1(), r2);
    for (const [ours, theirs] of [[lower, upper], [upper, lower]] as const) {
      const result = merge(start, ours, theirs);
      expect(result.conflicts.map((conflict) => conflict.blockId)).toEqual(["t"]);
      expect(allTexts(result.doc)).toEqual(expect.arrayContaining(["a0", "b0", "a1", "b1", "a2", "b2"]));
    }
  });

  test("a grid problem a side already had doesn't stop a clean merge", () => {
    const gapped = (a1: string, a2: string): Doc => doc(table(column("c1"), column("c2"), row("r1", placed("r1c1", a1, "c1"), placed("r1c2", "b1", "c2")), row("r2", placed("r2c1", a2, "c1"))));
    const result = merge(gapped("a1", "a2"), gapped("a1 ours", "a2"), gapped("a1", "a2 theirs"));
    expect(result.conflicts).toEqual([]);
    expect(allTexts(result.doc)).toEqual(["a1 ours", "b1", "a2 theirs"]);
  });

  test("a block moved out of a list on one side and changed in it on the other can't be merged", () => {
    const moved = doc(para("a", "alpha"), list(item("i1", "one"), item("i3", "three")), item("i2", "two"));
    const changed = doc(para("a", "alpha"), list(item("i1", "one ours"), item("i2", "two theirs"), item("i3", "three")));
    expect(mergeByBlock(listBase, moved, changed)).toBeNull();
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

  test("nesting at the depth limit, changed at the bottom on both sides", () => {
    const chain = (leaves: readonly string[]): Doc => {
      let block: Block = { id: "bottom", type: "blockquote", children: leaves.map((text, index) => para(`leaf${index}`, text)) };
      for (let level = 0; level < 98; level++) block = { id: `n${level}`, type: "blockquote", children: [block, para(`side${level}`, "x".repeat(200))] };
      return doc(block);
    };
    within(() => expect(merge(chain(["a", "b"]), chain(["a ours", "b"]), chain(["a", "b theirs"])).conflicts).toEqual([]));
  });

  test("many tables with huge spans, a different cell changed on each side", () => {
    // 300 tables need about 9M grid slots checked, three times the budget, so the later ones are conflicts.
    const count = 300;
    const huge = { rowspan: 1_000_000, colspan: 1_000_000 };
    const make = (changed: "ours" | "theirs" | null): Doc =>
      doc(
        ...Array.from({ length: count }, (_, index): Block => ({
          id: `t${index}`,
          type: "table",
          children: [0, 1].map((r): Block => ({
            id: `t${index}r${r}`,
            type: "table_row",
            children: [0, 1].map((c): Block => {
              const text = r === 0 && c === 0 && changed === "ours" ? "ours" : r === 1 && c === 1 && changed === "theirs" ? "theirs" : "same";
              return { id: `t${index}r${r}c${c}`, type: "table_cell", attrs: huge, children: [para(`t${index}r${r}c${c}p`, text)] };
            }),
          })),
        })),
      );
    // Every side already has the same overlaps, so the first tables merge; past the grid budget, the rest are conflicts.
    within(() => expect(merge(make(null), make("ours"), make("theirs")).conflicts.length).toBeGreaterThan(0));
  });

  test("nesting past the depth limit", () => {
    const deep = doc(nestedBlocks(20_000));
    within(() => expect(mergeByBlock(deep, deep, deep)).toBeNull());
  });
});
