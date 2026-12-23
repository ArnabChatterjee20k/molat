import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { SegmentedText, boundaryEmbed, endEmbed, holdEmbed, joinEmbed, type Attributes, type DeltaOp, type Segment } from "../src/segments.ts";

const boundary = (block: string) => ({ insert: boundaryEmbed({ block, token: `t-${block}` }) });
const end = { insert: endEmbed };

describe("segmented shared text", () => {
  it("reads blocks' segments and maps content offsets to Y.Text indexes", () => {
    const text = SegmentedText.from([boundary("a"), { insert: "hello" }, end, boundary("b"), { insert: "x" }, end]);
    const a = text.segmentOf("t-a")!;
    expect(a.length).toBe(5);
    expect(text.indexIn(a, 0)).toBe(1);
    expect(text.indexIn(a, 5)).toBe(6);
    expect(text.pointAt(6)).toEqual({ segment: a, offset: 5 });
    // Right before b's boundary is still the end of a.
    expect(text.pointAt(7)).toEqual({ segment: a, offset: 5 });
    expect(text.pointAt(9)).toEqual({ segment: text.segmentOf("t-b"), offset: 1 });
    expect(() => text.indexIn(a, 6)).toThrow(RangeError);
  });

  it("a boundary inserted mid-text hands the tail to the new block, keeping where each unit came from", () => {
    const text = SegmentedText.from([boundary("a"), { insert: "hello" }, end]);
    const before = text.segmentOf("t-a")!;
    const change = text.apply([{ retain: 3 }, end, boundary("b")]);
    const a = text.segmentOf("t-a")!;
    const b = text.segmentOf("t-b")!;
    expect([a.length, b.length]).toEqual([2, 3]);
    expect(change.consumed.has(before)).toBe(true);
    expect(change.rebuilt.get(b)).toEqual([{ kind: "text", text: "llo", attributes: {}, origin: { segment: before, offset: 2, attributes: {} } }]);
  });

  it("deleting a boundary joins the content to the segment before it", () => {
    const text = SegmentedText.from([boundary("a"), { insert: "ab" }, end, boundary("b"), { insert: "cd" }, end]);
    text.apply([{ retain: 3 }, { delete: 2 }]);
    expect(text.segmentOf("t-b")).toBeUndefined();
    expect(text.segmentOf("t-a")!.length).toBe(4);
    expect(text.all().map((segment) => segment.boundary?.block ?? null)).toEqual([null, "a"]);
  });

  it("formatting from a peer cannot set an attributes object's prototype", () => {
    const text = SegmentedText.from([boundary("a"), { insert: "ab" }, end]);
    text.apply([{ retain: 1 }, { retain: 2, attributes: JSON.parse('{"__proto__": {"polluted": true}, "bold": true}') }]);
    const unit = text.segmentOf("t-a")!.units[0]!;
    expect(unit.kind === "text" && unit.attributes).toEqual({ bold: true });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(unit.kind === "text" && Object.getPrototypeOf(unit.attributes)).toBe(Object.prototype);
  });

  // A long text is kept in chunks (#195): after any change, it must read as the same text read whole.
  it("after random changes to a long text, it matches the text read from scratch", () => {
    const edit = fc.record({
      at: fc.nat(),
      kind: fc.constantFrom("text", "boundary", "end", "atom", "delete", "format"),
      count: fc.integer({ min: 1, max: 6 }),
      token: fc.nat(200),
      bold: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 150 }), fc.array(edit, { maxLength: 20 }), (blocks, edits) => {
        // The Y.Text as units: a character, an atom, a boundary or an end marker.
        let model: Unit[] = [];
        for (let i = 0; i < blocks; i++) model.push({ kind: "boundary", token: `t${i}` }, { kind: "char", attributes: {} }, { kind: "char", attributes: {} }, { kind: "end" });
        const text = SegmentedText.from(deltaOf(model));
        for (const { at, kind, count, token, bold } of edits) {
          const place = at % (model.length + 1);
          const room = Math.min(count, model.length - place);
          const attributes: Attributes = bold ? { bold: true } : {};
          let change: DeltaOp;
          if (kind === "delete" || kind === "format") {
            if (room === 0) continue;
            change = kind === "delete" ? { delete: room } : { retain: room, attributes: { bold: bold ? true : null } };
            const formatted = model.slice(place, place + room).map((unit) => (unit.kind === "char" || unit.kind === "atom" ? { ...unit, attributes } : unit));
            model = [...model.slice(0, place), ...(kind === "format" ? formatted : []), ...model.slice(place + room)];
          } else {
            let units: Unit[];
            if (kind === "text") {
              units = Array.from({ length: count }, (): Unit => ({ kind: "char", attributes }));
              change = { insert: "x".repeat(count), attributes };
            } else {
              units = [kind === "boundary" ? { kind, token: `t${token}` } : kind === "end" ? { kind } : { kind, attributes }];
              change = deltaOf(units)[0]!;
            }
            model = [...model.slice(0, place), ...units, ...model.slice(place)];
          }
          text.apply([{ retain: place }, change]);
          const whole = SegmentedText.from(deltaOf(model));
          expect(JSON.stringify(text.all().map(shapeOf))).toBe(JSON.stringify(whole.all().map(shapeOf)));
          expect(text.size).toBe(whole.size);
          // Where each segment is, found through the chunks.
          const misplaced: number[] = [];
          let start = 0;
          text.all().forEach((segment, i) => {
            if (text.at(i) !== segment || text.ordinal(segment) !== i || text.startOf(segment) !== start) misplaced.push(i);
            start += segment.size;
          });
          expect(misplaced).toEqual([]);
          const tokens = [...whole.segmentsByToken()].map(([token, segment]) => [token, whole.ordinal(segment)]);
          expect([...text.segmentsByToken()].map(([token, segment]) => [token, text.ordinal(segment)]).sort()).toEqual(tokens.sort());
        }
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("an edit leaves the same segments as the same change by a peer", () => {
    const attributes = fc.constantFrom<Attributes>({}, {}, { bold: true });
    const insert: fc.Arbitrary<DeltaOp> = fc.oneof(
      fc.record({ insert: fc.constantFrom("a", "bc", "\u{1f600}", "d\u{1f600}e"), attributes }),
      fc.nat(12).map((id) => boundary(`${id}`)),
      fc.constant(end),
      fc.nat(4).map((id) => ({ insert: joinEmbed(`${id}`) })),
      fc.nat(4).map((id) => ({ insert: holdEmbed({ block: `${id}`, token: `h${id}` }) })),
      fc.record({ insert: fc.constant({ type: "atom" }), attributes }),
    );
    const step = fc.oneof(insert, fc.record({ retain: fc.integer({ min: 1, max: 12 }) }), fc.record({ delete: fc.integer({ min: 1, max: 6 }) }), fc.record({ retain: fc.integer({ min: 1, max: 4 }), attributes: fc.constantFrom({ bold: true }, { bold: null }) }));
    const places = (text: SegmentedText) => [...text.segmentsByToken()].map(([token, segment]) => [token, text.ordinal(segment)]).sort();
    fc.assert(
      fc.property(fc.array(insert, { maxLength: 40 }), fc.array(fc.tuple(fc.nat(40), fc.array(step, { maxLength: 5 })), { maxLength: 6 }), (start, changes) => {
        const [edited, applied] = [SegmentedText.from(start), SegmentedText.from(start)];
        for (const [at, steps] of changes) {
          // Cut short where it would go past the end.
          let left = applied.size;
          const delta: DeltaOp[] = [];
          for (const op of [{ retain: at }, ...steps]) {
            if ("insert" in op) delta.push(op);
            else {
              const size = Math.min("retain" in op ? op.retain : op.delete, left);
              left -= size;
              if (size > 0) delta.push("retain" in op ? { ...op, retain: size } : { delete: size });
            }
          }
          const { from, to } = applied.apply(delta);
          expect(edited.edit(delta)).toMatchObject({ from, to });
          expect(edited.all()).toEqual(applied.all());
          expect(edited.size).toBe(applied.size);
          expect(places(edited)).toEqual(places(applied));
        }
      }),
      { numRuns: propertyRuns() },
    );
  });
});

type Unit =
  | { readonly kind: "char"; readonly attributes: Attributes }
  | { readonly kind: "atom"; readonly attributes: Attributes }
  | { readonly kind: "boundary"; readonly token: string }
  | { readonly kind: "end" };

/** The delta that inserts these units, as Yjs gives a whole Y.Text. */
function deltaOf(units: readonly Unit[]): DeltaOp[] {
  return units.map((unit): DeltaOp => {
    if (unit.kind === "char") return { insert: "x", attributes: unit.attributes };
    if (unit.kind === "atom") return { insert: { type: "atom" }, attributes: unit.attributes };
    return unit.kind === "end" ? end : { insert: boundaryEmbed({ block: `b${unit.token}`, token: unit.token }) };
  });
}

function shapeOf(segment: Segment): unknown {
  return { boundary: segment.boundary, units: segment.units, length: segment.length, size: segment.size };
}
