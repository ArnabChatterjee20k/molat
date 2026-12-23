// A merged document put into an open editor: nothing typed since is lost, nothing that was merged is left out.
import { createEditor, createSchema, defaultSchema, type Block, type Doc, type Editor, type Schema } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../../test-support/time-budget.ts";
import { showMerged } from "../../src/backend/outside-changes.ts";
import { IdSource, random, randomOperation } from "../support/random-edits.ts";
import { canonicalJson } from "../support/reference-applier.ts";
import { testSchema } from "../support/schema.ts";

const ada = { kind: "user", id: "ada" } as const;
const schema = createSchema(testSchema);
const para = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const list = (id: string, ...items: string[]): Block => ({ id, type: "bullet_list", children: items.map((item) => ({ id: item, type: "list_item", children: [para(`${item}-text`, item)] })) });
const docOf = (...blocks: Block[]): Doc => ({ blocks });
const open = (doc: Doc, withSchema: Schema = defaultSchema): Editor => createEditor({ doc, schema: withSchema, actor: ada });
const type = (editor: Editor, blockId: string, offset: number, text: string): void => {
  expect(editor.apply({ ops: [{ type: "insert_inline", blockId, offset, inlines: [{ text }] }], actor: ada, selectionAfter: { kind: "text", anchor: { blockId, offset: offset + text.length }, head: { blockId, offset: offset + text.length } } }).ok).toBe(true);
};

describe("a merged document in an open editor", () => {
  it("shows the other side's changes around the caret, and undo takes back only this person's typing", () => {
    const editor = open(docOf(para("a", "alpha"), para("b", "beta"), list("l", "one", "two")));
    type(editor, "a", 5, " mine");
    const sent = editor.doc;
    const merged = docOf(para("new", "new"), para("a", "alpha mine"), para("b", "beta theirs"), list("l", "zero", "one"));
    expect(showMerged(editor, sent, merged)).toBe(editor.doc);
    expect(editor.doc).toEqual(merged);
    expect(editor.selection).toMatchObject({ head: { blockId: "a", offset: 10 } });
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc).toEqual(docOf(para("new", "new"), para("a", "alpha"), para("b", "beta theirs"), list("l", "zero", "one")));
    expect(editor.can("undo")).toBe(false);
  });

  it("keeps what was typed since the save, and says that it isn't saved", () => {
    const editor = open(docOf(para("a", "alpha"), para("b", "beta")));
    const sent = editor.doc;
    type(editor, "a", 5, " later");
    const merged = docOf(para("a", "alpha"), para("b", "beta theirs"), para("c", "theirs"));
    expect(showMerged(editor, sent, merged)).toEqual(merged);
    expect(editor.doc).toEqual(docOf(para("a", "alpha later"), para("b", "beta theirs"), para("c", "theirs")));
  });

  it("doesn't take an edit a listener makes in reply for saved", () => {
    const editor = open(docOf(para("a", "alpha"), para("b", "beta")));
    const stop = editor.subscribe(() => {
      stop();
      type(editor, "a", 0, "reply ");
    });
    const merged = docOf(para("a", "alpha"), para("b", "beta theirs"));
    expect(showMerged(editor, editor.doc, merged)).toEqual(merged);
    expect(editor.doc.blocks[0]).toEqual(para("a", "reply alpha"));
  });

  it("changes nothing when both changed the same block, one deleted what the other changed, or the merge is no document", () => {
    const start = docOf(para("a", "alpha"), para("b", "beta"));
    for (const merged of [docOf(para("a", "theirs"), para("b", "beta")), docOf(para("b", "beta")), docOf(para("a", "alpha"), para("a", "twice")), { blocks: "none" } as unknown as Doc]) {
      const editor = open(start);
      const sent = editor.doc;
      type(editor, "a", 0, "typed ");
      const before = editor.doc;
      expect(showMerged(editor, sent, merged)).toBeNull();
      expect(editor.doc).toBe(before);
    }
    const editor = open(start);
    const sent = editor.doc;
    expect(editor.apply({ ops: [{ type: "remove_block", blockId: "a" }], actor: ada }).ok).toBe(true);
    expect(showMerged(editor, sent, docOf(para("a", "theirs"), para("b", "beta")))).toBeNull();
    // Moved here, deleted there.
    const mover = open(docOf(para("a", "alpha"), list("l", "one", "two"), list("m", "three")));
    const sentByMover = mover.doc;
    expect(mover.apply({ ops: [{ type: "move_block", blockId: "one", parentId: "m", index: 0 }], actor: ada }).ok).toBe(true);
    expect(showMerged(mover, sentByMover, docOf(para("a", "alpha"), list("l", "two"), list("m", "three")))).toBeNull();
  });

  it("never loses an edit of either side, whatever both do", () => {
    let shownWithEdits = 0;
    fc.assert(
      fc.property(fc.integer(), fc.integer({ min: 0, max: 12 }), fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 4 }), (seed, sentEdits, outsideEdits, laterEdits) => {
        const pick = random(seed);
        const ids = new IdSource();
        const edit = (editor: Editor, count: number): void => {
          for (let i = 0; i < count; i++) editor.apply({ ops: [randomOperation(editor.doc, pick, ids)], actor: ada });
        };
        const editor = open(docOf(para("a", "alpha"), { id: "q", type: "quote", children: [para("b", "beta"), para("c", "gamma")] }, para("d", "delta")), schema);
        edit(editor, sentEdits);
        const sent = editor.doc;
        const others = open(sent, schema);
        edit(others, outsideEdits);
        const merged = others.doc;
        edit(editor, laterEdits);
        const mine = editor.doc;

        const saved = showMerged(editor, sent, merged);
        if (saved === null) {
          expect(mine).not.toBe(sent);
          expect(editor.doc).toBe(mine);
          return;
        }
        expect(canonicalJson(saved)).toBe(canonicalJson(merged));
        if (mine === sent) {
          expect(saved).toBe(editor.doc);
          return;
        }
        shownWithEdits++;
        const [was, theirs, ours, now] = [sent, merged, mine, editor.doc].map(partsOf) as [Parts, Parts, Parts, Parts];
        const expected = new Map<string, string>();
        for (const id of new Set([...theirs.keys(), ...ours.keys()])) {
          // Deleted on one side.
          if (was.has(id) && !(theirs.has(id) && ours.has(id))) continue;
          const own = ours.get(id);
          expected.set(id, own === undefined || own === was.get(id) ? theirs.get(id)! : own);
        }
        expect(new Map([...now].sort())).toEqual(new Map([...expected].sort()));
      }),
      { numRuns: propertyRuns() },
    );
    expect(shownWithEdits).toBeGreaterThan(propertyRuns() / 10);
  });

  it("takes time that grows with the document, not faster", () => {
    const count = 2000;
    const blocks = Array.from({ length: count }, (_, i) => para(`p${i}`, `line ${i}`));
    const sent = open(docOf(...blocks)).doc;
    const merged = docOf(...blocks.flatMap((block, i) => [{ ...block, content: [{ text: `theirs ${i}` }] }, para(`n${i}`, "new")]));
    const long = para("long", "ab".repeat(75_000));
    const cases: [Doc, Doc][] = [
      [sent, merged],
      [sent, docOf(...[...blocks].reverse())],
      [docOf(long), docOf({ ...long, content: [{ text: `x${"ba".repeat(75_000)}y` }] })],
    ];
    for (const [from, to] of cases) {
      const { ms } = timeFastest(() => {
        const editor = open(from);
        expect(showMerged(editor, editor.doc, to)).toBe(editor.doc);
      });
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });
});

type Parts = Map<string, string>;

/** Each block's own part, and the container it is in, which one side can change while the other edits the block. */
function partsOf(doc: Doc): Parts {
  const parts: Parts = new Map();
  const walk = (blocks: readonly Block[], parent: string): void => {
    for (const { children, ...own } of blocks) {
      parts.set(own.id, canonicalJson(own)).set(`${own.id} is in`, parent);
      walk(children ?? [], own.id);
    }
  };
  walk(doc.blocks, "");
  return parts;
}
