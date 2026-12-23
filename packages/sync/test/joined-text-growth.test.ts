// Counts the work of opening and editing a document with many joined blocks (#848).
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Operation } from "@molat/engine";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { bindYDoc, readDoc } = await loadCounted(() => import("../src/index.ts"));
const { paragraph, Session } = await loadCounted(() => import("./support/session.ts"));

/** A document where `count` blocks were joined into the ones above, half of them then removed by someone else. */
function joined(count: number): Y.Doc {
  const session = new Session(2, Array.from({ length: 2 * count }, (_, i) => paragraph(`p${i}`, `text ${i}`)));
  const editsOf = (op: (i: number) => Operation, step: number) => Array.from({ length: Math.ceil(count / step) }, (_, i) => op(i * step));
  const [joiner, remover] = [session.people[0]!, session.people[1]!];
  joiner.editor.apply({ ops: editsOf((i) => ({ type: "merge_block", blockId: `p${2 * i + 1}`, intoBlockId: `p${2 * i}` }), 1), actor: joiner.editor.actor });
  remover.editor.apply({ ops: editsOf((i) => ({ type: "remove_block", blockId: `p${2 * i}` }), 2), actor: remover.editor.actor });
  session.sync();
  return joiner.ydoc;
}

describe("many joins", () => {
  it("8x as many take about 8x the work to read and to open", () => {
    const [small, large] = [joined(100), joined(800)];
    const read = measureGrowth(() => readDoc(small), () => readDoc(large));
    expect(read.ratio, read.text).toBeLessThan(LINEAR_LIMIT);
    const opened = measureGrowth(() => bindYDoc(small, { onRemoteTransaction: () => {} }), () => bindYDoc(large, { onRemoteTransaction: () => {} }));
    expect(opened.ratio, opened.text).toBeLessThan(LINEAR_LIMIT);
  }, 60_000);

  it("a keystroke takes no more work with 8x as many", () => {
    const typed = (count: number) => {
      const ydoc = joined(count);
      const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
      const type = () => binding.applyOperations([{ type: "insert_inline", blockId: "p2", offset: 0, inlines: [{ text: "x" }] }]);
      // The first one still looks through what the joins changed.
      type();
      return type;
    };
    const growth = measureGrowth(typed(100), typed(800));
    expect(growth.ratio, growth.text).toBeLessThan(2);
  }, 60_000);
});

/** A document a broken or hostile peer wrote: one text whose end markers name `names`, and entries that all point at it. */
function forged(count: number, entryOf: (i: number) => { id: string; boundary: string; joined?: true }, segments = 1): Y.Doc {
  const ydoc = new Y.Doc();
  const text = new Y.Text();
  ydoc.getMap("texts").set("t", text);
  const names = Array.from({ length: count }, (_, i) => ({ insert: { end: true, block: `n${i}` } }));
  const loose = Array.from({ length: segments }, (_, i) => [{ insert: { block: "gone", boundary: `s${i}` } }, { insert: { end: true, block: `n${i}` } }, { insert: "x" }]).flat();
  text.applyDelta([{ insert: { block: "gone", boundary: "s" } }, ...names, { insert: "x" }, ...loose]);
  const blocks = ydoc.getMap("blocks");
  ydoc.transact(() => {
    for (let i = 0; i < count; i++) {
      const { id, ...rest } = entryOf(i);
      blocks.set(id, new Y.Map(Object.entries({ type: "paragraph", attrs: {}, kind: "text", parent: null, order: `a${i.toString(36).padStart(4, "0")}V`, text: "t", ...rest })));
    }
  });
  return ydoc;
}

describe("many names in one text", () => {
  it.each<[string, (count: number) => Y.Doc]>([
    ["none of the blocks that point at it is named", (count) => forged(count, (i) => ({ id: `other${i}`, boundary: "s" }))],
    ["every named block points at it", (count) => forged(count, (i) => ({ id: `n${count - 1 - i}`, boundary: "s" }))],
    ["every named block was joined and has loose text", (count) => forged(count, (i) => ({ id: `n${i}`, boundary: "none", joined: true }), count)],
    ["every named block points at the loose text of another", (count) => forged(count, (i) => ({ id: `n${i}`, boundary: `s${(i + 1) % count}` }), count)],
  ])("8x as many take about 8x the work to read and to open: %s", (_, make) => {
    const [small, large] = [make(100), make(800)];
    const read = measureGrowth(() => readDoc(small), () => readDoc(large));
    expect(read.ratio, read.text).toBeLessThan(LINEAR_LIMIT);
    const opened = measureGrowth(() => bindYDoc(small, { onRemoteTransaction: () => {} }), () => bindYDoc(large, { onRemoteTransaction: () => {} }));
    expect(opened.ratio, opened.text).toBeLessThan(LINEAR_LIMIT);
  }, 60_000);
});
