import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createState, findSuggestions, normalizeDoc, runCommand, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, Inline, Mark } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

const user: Actor = { kind: "user", id: "u1" };
const authors: Record<string, Actor> = {
  s1: { kind: "agent", id: "a1", model: "m1", runId: "r1" },
  s2: { kind: "user", id: "u2" },
  s3: { kind: "user", id: "u1" },
};
const ids = Object.keys(authors);

// The model: each block is a list of units (a character or an atom), each with its own marks.
interface Unit {
  readonly atom: boolean;
  readonly char: string;
  readonly suggestions: readonly { readonly type: "insertion" | "deletion"; readonly id: string }[];
  readonly bold: boolean;
  readonly thread: string | null;
}

const unitArb: fc.Arbitrary<Unit> = fc.record({
  atom: fc.integer({ min: 0, max: 7 }).map((n) => n === 0),
  char: fc.constantFrom("a", "b", " ", "é"),
  suggestions: fc.uniqueArray(fc.record({ type: fc.constantFrom("insertion" as const, "deletion" as const), id: fc.constantFrom(...ids) }), {
    maxLength: 3,
    selector: (s) => `${s.type}:${s.id}`,
  }),
  bold: fc.boolean(),
  thread: fc.constantFrom(null, "t1", "t2"),
});

const docArb = fc.array(fc.array(unitArb, { maxLength: 12 }), { minLength: 1, maxLength: 4 });

function marksOf(unit: Unit): Mark[] {
  const marks: Mark[] = unit.suggestions.map((s) => ({ type: s.type, attrs: { suggestion: s.id, author: { ...authors[s.id]! } } }));
  if (unit.bold) marks.push({ type: "bold" });
  if (unit.thread) marks.push({ type: "comment", attrs: { thread: unit.thread } });
  return marks;
}

function toDoc(blocks: readonly (readonly Unit[])[]): Doc {
  return normalizeDoc({
    blocks: blocks.map(
      (units, i): Block => ({
        id: `b${i}`,
        type: "paragraph",
        content: units.map((unit): Inline => {
          const marks = marksOf(unit);
          const base = unit.atom ? { type: "mention", attrs: { id: "x" } } : { text: unit.char };
          return marks.length ? { ...base, marks } : base;
        }),
      }),
    ),
  });
}

/** What accepting (or rejecting) `chosen` should leave, computed on the model. */
function resolved(blocks: readonly (readonly Unit[])[], chosen: ReadonlySet<string>, accept: boolean): Unit[][] {
  const removedType = accept ? "deletion" : "insertion";
  return blocks.map((units) =>
    units
      .filter((unit) => !unit.suggestions.some((s) => s.type === removedType && chosen.has(s.id)))
      .map((unit) => ({ ...unit, suggestions: unit.suggestions.filter((s) => !chosen.has(s.id)) })),
  );
}

describe("accepting and rejecting suggestions (property)", () => {
  it("leave exactly the text the model expects, keep every other mark, and undo in one step", () => {
    fc.assert(
      fc.property(docArb, fc.subarray(ids, { minLength: 1 }), fc.boolean(), (blocks, chosenIds, accept) => {
        const doc = toDoc(blocks);
        const present = new Set(findSuggestions(doc).map((s) => s.id));
        const state = createState({ doc });
        const result = runCommand(state, accept ? "acceptSuggestions" : "rejectSuggestions", { suggestions: chosenIds }, user, { time: 0 });
        if (!chosenIds.every((id) => present.has(id))) {
          expect(result.ok ? "ok" : result.error.code).toBe("suggestion_not_found");
          return;
        }
        if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
        const after = result.value.state.doc;
        expect(after).toEqual(toDoc(resolved(blocks, new Set(chosenIds), accept)));
        expect(validateDoc(after, state.schema).ok).toBe(true);
        expect(findSuggestions(after).filter((s) => chosenIds.includes(s.id))).toEqual([]);
        const undone = undo(result.value.state, user);
        if (!undone.ok) throw new Error(undone.error.message);
        expect(undone.value.state.doc).toEqual(doc);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("accept then reject of the rest, in any split, matches the model and leaves no suggestion", () => {
    fc.assert(
      fc.property(docArb, fc.subarray(ids), (blocks, acceptedIds) => {
        const doc = toDoc(blocks);
        let state = createState({ doc });
        let model = blocks.map((units) => [...units]);
        for (const [accept, chosen] of [[true, acceptedIds], [false, ids.filter((id) => !acceptedIds.includes(id))]] as const) {
          const live = chosen.filter((id) => findSuggestions(state.doc).some((s) => s.id === id));
          if (live.length === 0) continue;
          const result = runCommand(state, accept ? "acceptSuggestions" : "rejectSuggestions", { suggestions: live }, user, { time: 0 });
          if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
          state = result.value.state;
          model = resolved(model, new Set(live), accept);
        }
        expect(state.doc).toEqual(toDoc(model));
        expect(findSuggestions(state.doc)).toEqual([]);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
