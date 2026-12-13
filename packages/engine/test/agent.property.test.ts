import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { blockHash, createState, findBlock, readDocument, runAgentEdit, undo } from "../src/index.ts";
import type { AgentBlock, Block, Doc, EditorState } from "../src/index.ts";

const agent = { kind: "agent", id: "agent", model: "m", runId: "r" } as const;

const text = fc.string({ unit: fc.constantFrom("a", "b", "B", " ", "İ"), maxLength: 12 });

/** A doc of paragraphs and bullet lists with unique ids. */
const docs = fc.array(fc.oneof(text.map((t) => ({ kind: "p" as const, texts: [t] })), fc.array(text, { minLength: 1, maxLength: 3 }).map((texts) => ({ kind: "list" as const, texts }))), { minLength: 1, maxLength: 6 }).map((shapes): Doc => {
  let n = 0;
  const paragraph = (t: string): Block => ({ id: `b${n++}`, type: "paragraph", content: t ? [{ text: t }] : [] });
  return {
    blocks: shapes.map((shape) =>
      shape.kind === "p" ? paragraph(shape.texts[0]!) : { id: `b${n++}`, type: "bullet_list", children: shape.texts.map((t) => ({ id: `b${n++}`, type: "list_item", children: [paragraph(t)] })) },
    ),
  };
});

/** Numbers in [0, 1) that pick parts of the edit once the doc is known. */
const picks = fc.tuple(fc.integer({ min: 0, max: 2 }), fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), text);

type Picks = [number, number, number, number, string];

function pick<T>(items: readonly T[], at: number): T {
  return items[Math.floor(at * items.length)]!;
}

/** An edit an agent could compute from a fresh read: a replace, an insert after a block, or a patch. */
function editFrom(state: EditorState, [kind, a, b, c, newText]: Picks): Record<string, unknown> {
  const read = readDocument(state.doc);
  if (!read.ok) throw new Error(read.error.message);
  const blocks = read.value.blocks;
  const textBlocks = blocks.filter((block) => block.text !== undefined);
  if (kind === 0) {
    const target = pick(textBlocks, a);
    const length = target.text!.length;
    const from = Math.floor(b * (length + 1));
    const to = from + Math.floor(c * (length - from + 1));
    return { kind: "replace", blockId: target.id, from, to, text: newText, expectedBlocks: { [target.id]: target.hash } };
  }
  if (kind === 1) {
    // Paragraphs fit next to top-level blocks and next to paragraphs in list items. The id is
    // given so the dry run and the real edit can be compared (fresh ids differ between runs).
    const anchors = blocks.filter((block) => block.parentId === null || block.type === "paragraph");
    const anchor = pick(anchors, a);
    return { kind: "insert", at: { after: anchor.id }, blocks: [{ id: "new", type: "paragraph", content: newText ? [{ text: newText }] : [] }], expectedBlocks: { [anchor.id]: anchor.hash } };
  }
  const target = pick(textBlocks, a);
  const offset = Math.floor(b * (target.text!.length + 1));
  return { kind: "patch", ops: [{ type: "insert_inline", blockId: target.id, offset, inlines: [{ text: newText || "x" }] }], expectedBlocks: { [target.id]: target.hash } };
}

function hashesMatch(doc: Doc, blocks: readonly AgentBlock[]): boolean {
  return blocks.every((block) => blockHash(findBlock(doc, block.id)!) === block.hash);
}

describe("agent edits (property)", () => {
  it("an edit planned from a fresh read applies; its dry run previews the same result and changes nothing; the agent's undo restores the doc", () => {
    fc.assert(
      fc.property(docs, picks, (doc, choice) => {
        const state = createState({ doc });
        const edit = editFrom(state, choice);
        const preview = runAgentEdit(state, { ...edit, dryRun: true }, agent);
        const real = runAgentEdit(state, edit, agent);
        if (!preview.ok || !real.ok) return false;
        expect(state.doc).toEqual(createState({ doc }).doc);
        expect(preview.value.state.doc).toEqual(real.value.state.doc);
        expect(preview.value.transaction.ops).toEqual(real.value.transaction.ops);
        expect(hashesMatch(real.value.state.doc, real.value.blocks)).toBe(true);
        // An edit that changes nothing (say, empty text over an empty range) leaves no undo step.
        if (real.value.transaction.ops.length === 0) return true;
        const undone = undo(real.value.state, agent);
        expect(undone.ok && undone.value.state.doc).toEqual(state.doc);
        return true;
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("an edit sent again after the block it addresses changed fails with version_conflict and changes nothing", () => {
    fc.assert(
      fc.property(docs, picks, (doc, choice) => {
        const state = createState({ doc });
        const edit = editFrom(state, choice);
        // Someone else changes the addressed block first.
        const [id] = Object.keys(edit.expectedBlocks as object);
        const target = findBlock(state.doc, id!)!;
        const other = target.content
          ? runAgentEdit(state, { kind: "replace", blockId: id, from: 0, to: 0, text: "Z", expectedBlocks: { [id!]: blockHash(target) } }, { kind: "user", id: "u" })
          : runAgentEdit(state, { kind: "patch", ops: [{ type: "remove_block", blockId: id }], expectedBlocks: { [id!]: blockHash(target) } }, { kind: "user", id: "u" });
        if (!other.ok) return true; // e.g. removing the only block of a list
        const replayed = runAgentEdit(other.value.state, edit, agent);
        return !replayed.ok && replayed.error.code === "version_conflict";
      }),
      { numRuns: propertyRuns() },
    );
  });
});
