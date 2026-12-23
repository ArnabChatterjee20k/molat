// SplitOrigins reads the document once and then only the operations made since. Whatever operations
// ran, and whenever it was asked, it names the same splits as reading the whole document again (#764).
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { runOperation, startRun, type OperationRun } from "../src/apply-operation.ts";
import { defaultSchema } from "../src/index.ts";
import type { Block, BlockSuggestion, Operation } from "../src/index.ts";
import { SplitOrigins } from "../src/split-origins.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

const author = { kind: "user", id: "u1" } as const;
const splitFrom = (from: string): BlockSuggestion => ({ kind: "split", suggestion: "s1", author, from });

function blocksIn(run: OperationRun): Block[] {
  const all: Block[] = [];
  const visit = (blocks: readonly Block[]) => blocks.forEach((block) => (all.push(block), visit(block.children ?? [])));
  visit(run.view.doc.blocks);
  return all;
}

type Kind = "split" | "merge" | "suggest" | "clear" | "insert" | "insertNested" | "remove" | "ask";

const step = fc.record({ kind: fc.constantFrom<Kind>("split", "merge", "suggest", "suggest", "clear", "insert", "insertNested", "remove", "ask"), a: fc.nat(30), b: fc.nat(30) });

function operationFor({ kind, a, b }: { kind: Kind; a: number; b: number }, run: OperationRun, newId: string): Operation | undefined {
  const texts = blocksIn(run).filter((block) => block.content);
  const [first, second] = [texts[a % texts.length]!, texts[b % texts.length]!];
  const text = (id: string): Block => ({ id, type: "paragraph", content: [{ text: "x" }], suggestion: splitFrom(second.id) });
  switch (kind) {
    case "split": return { type: "split_block", blockId: first.id, offset: 0, newBlockId: newId };
    case "merge": return first.id === second.id ? undefined : { type: "merge_block", blockId: first.id, intoBlockId: second.id };
    case "suggest": return { type: "set_block", blockId: first.id, suggestion: splitFrom(second.id) };
    case "clear": return { type: "set_block", blockId: first.id, suggestion: b % 2 === 0 ? null : { kind: "insert", suggestion: "s2", author } };
    case "insert": return { type: "insert_block", parentId: null, index: 0, block: text(newId) };
    case "insertNested": return { type: "insert_block", parentId: null, index: 0, block: { id: newId, type: "blockquote", children: [text(`${newId}-in`)] } };
    case "remove": return texts.length > 1 ? { type: "remove_block", blockId: first.id } : undefined;
    case "ask": return undefined;
  }
}

describe("SplitOrigins", () => {
  it("names the splits a full read of the document finds", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        const run = startRun({ blocks: [{ id: "p0", type: "paragraph", content: [{ text: "a" }] }, { id: "p1", type: "paragraph", content: [{ text: "b" }], suggestion: splitFrom("p0") }] }, defaultSchema);
        const origins = new SplitOrigins(run);
        const check = () => {
          const blocks = blocksIn(run);
          for (const { id } of blocks) {
            const expected = blocks.filter(({ suggestion }) => suggestion?.kind === "split" && suggestion.from === id).map((block) => block.id);
            expect(new Set(origins.madeOff(id)), id).toEqual(new Set(expected));
          }
        };
        steps.forEach((made, i) => {
          const op = operationFor(made, run, `n${i}`);
          if (op) runOperation(run, op);
          else check();
        });
        check();
      }),
      { numRuns: propertyRuns() },
    );
  });
});
