// Property: concurrent typing, splits and merges keep every character exactly once and in the
// order its author saw it. Splits and merges only move block boundaries, so the text of the
// whole document, read in order, behaves like one shared string.
// Updates from one replica arrive in the order it sent them, as over a connection. (Yjs deletions
// carry no dependencies, so a reordering network can show a later split before the merge it was
// made after; replicas still converge, see convergence.test.ts, but not always to the intent.)
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { Block, Doc, Operation } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { schemaProblems } from "./support/schema.ts";

type Step = { kind: "edit"; replica: number; choice: number; at: number; offset: number } | { kind: "deliver"; pick: number };

const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant("edit" as const), replica: fc.nat(2), choice: fc.nat(9), at: fc.nat(), offset: fc.nat() }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("deliver" as const), pick: fc.nat() }) },
);

/** The document's text in reading order. Every test character is one UTF-16 unit. */
function textOf(doc: Doc): string {
  return doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")).join("");
}

/** A typed character and the characters its author saw on either side of it. */
interface Typed {
  readonly char: string;
  readonly left: string | undefined;
  readonly right: string | undefined;
}

class Editing {
  private nextChar = 0x4e00;
  private nextId = 0;
  readonly typed: Typed[] = [];

  edit(replica: Replica, choice: number, at: number, offset: number): void {
    const blocks = replica.doc.blocks;
    const index = at % blocks.length;
    const block = blocks[index]!;
    const length = textOf({ blocks: [block] }).length;
    const before = textOf({ blocks: blocks.slice(0, index) }).length;
    let op: Operation;
    if (choice < 5) {
      const char = String.fromCharCode(this.nextChar++);
      const at = offset % (length + 1);
      const whole = textOf(replica.doc);
      this.typed.push({ char, left: whole[before + at - 1], right: whole[before + at] });
      op = { type: "insert_inline", blockId: block.id, offset: at, inlines: [{ text: char }] };
    } else if (choice < 8 || index === 0) {
      op = { type: "split_block", blockId: block.id, offset: offset % (length + 1), newBlockId: `n${this.nextId++}` };
    } else {
      op = { type: "merge_block", blockId: block.id, intoBlockId: blocks[index - 1]!.id };
    }
    replica.edit([op]);
  }
}

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const initial = [paragraph("p0", "abcdefgh"), paragraph("p1", "ijklmnop"), paragraph("p2", "qrstuvwx")];

describe("text intent under concurrent splits and merges", () => {
  it("every character survives exactly once, in the order its author saw it", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 3 }), fc.array(step, { maxLength: 40 }), fc.array(fc.nat(), { maxLength: 20 }), (count, steps, finalPicks) => {
        const net = new Network(undefined, true);
        const replicas = Array.from({ length: count }, (_, i) => net.add(`r${i}`, i + 1));
        replicas[0]!.edit(initial.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
        net.settle();
        const editing = new Editing();

        for (const s of steps) {
          if (s.kind === "deliver") net.deliver(s.pick, true);
          else editing.edit(replicas[s.replica % count]!, s.choice, s.at, s.offset);
        }
        net.settle(finalPicks, true);

        const expected = storedDoc(replicas[0]!);
        for (const replica of replicas) {
          expect(storedDoc(replica), `${replica.name} Y.Doc`).toEqual(expected);
          expect(editorDoc(replica), `${replica.name} editor Doc`).toEqual(expected);
        }
        expect(schemaProblems(expected)).toEqual([]);

        const text = textOf(expected);
        const all = textOf({ blocks: initial }) + editing.typed.map((typed) => typed.char).join("");
        expect([...text].sort().join(""), "each character exactly once").toBe([...all].sort().join(""));
        for (const { char, left, right } of editing.typed) {
          const at = text.indexOf(char);
          if (left !== undefined) expect(text.indexOf(left), `${char} after ${left} in ${text}`).toBeLessThan(at);
          if (right !== undefined) expect(text.indexOf(right), `${char} before ${right} in ${text}`).toBeGreaterThan(at);
        }
      }),
      { numRuns: propertyRuns() },
    );
  });
});
