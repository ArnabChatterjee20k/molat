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

/** Runs `steps` on `count` replicas, settles, and checks convergence and every typed character's order. */
function checkTextIntent(count: number, steps: readonly Step[], finalPicks: readonly number[]): void {
  const net = new Network(undefined, true);
  const replicas = Array.from({ length: count }, (_, i) => net.add(`r${i}`, i + 1));
  replicas[0]!.edit(initial.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  net.settle();
  const editing = new Editing();

  for (const s of steps) {
    if (s.kind === "deliver") net.deliver(s.pick, true);
    else editing.edit(replicas[s.replica % count]!, s.choice, s.at, s.offset);
  }
  net.settle([...finalPicks], true);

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
}

const edit = (replica: number, choice: number, at: number, offset: number): Step => ({ kind: "edit", replica, choice, at, offset });

describe("text intent under concurrent splits and merges", () => {
  it("every character survives exactly once, in the order its author saw it", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 3 }), fc.array(step, { maxLength: 40 }), fc.array(fc.nat(), { maxLength: 20 }), checkTextIntent),
      { numRuns: propertyRuns() },
    );
  });

  // #145: counterexamples CI found. Each merges a block and splits after the join on one replica
  // while another splits the merged block at its start.
  it.each([
    ["seed -907094793", [edit(0, 8, 480839078, 0), edit(0, 5, 462914325, 725748862), edit(1, 5, 1125538985, 0), edit(0, 0, 586239134, 0)]],
    ["seed -2008110008", [edit(0, 8, 1777413044, 0), edit(1, 5, 525498059, 0), edit(0, 5, 37136091, 152381192), edit(0, 0, 154815236, 0)]],
    ["seed -1673244691", [edit(1, 5, 309359470, 0), edit(0, 8, 712782211, 0), edit(0, 5, 0, 560433994), edit(0, 0, 237650167, 0)]],
    ["seed 494601892", [edit(0, 8, 239413915, 0), edit(0, 0, 0, 0), edit(1, 5, 142262722, 0), edit(1, 0, 525015834, 1334801660), edit(0, 5, 0, 1069246382)]],
    ["seed -2053511535", [edit(0, 8, 47701108, 0), edit(1, 5, 98382163, 0), edit(0, 5, 0, 877186460), edit(0, 0, 35589472, 0)]],
  ] as const)("recorded case: %s", (_name, steps) => {
    checkTextIntent(2, steps, []);
  });

  it("#145: merge then split past the join, against a concurrent split at the start of the merged block", () => {
    const net = new Network(undefined, true);
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    a.edit(initial.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
    net.settle();
    a.edit([{ type: "merge_block", blockId: "p2", intoBlockId: "p1" }]);
    a.edit([{ type: "split_block", blockId: "p1", offset: 9, newBlockId: "n0" }]);
    b.edit([{ type: "split_block", blockId: "p2", offset: 0, newBlockId: "n1" }]);
    net.settle([], true);
    const expected = storedDoc(a);
    expect(storedDoc(b)).toEqual(expected);
    expect(editorDoc(a)).toEqual(expected);
    expect(editorDoc(b)).toEqual(expected);
    expect(textOf(expected)).toBe("abcdefghijklmnopqrstuvwx");
  });
});
