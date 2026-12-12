import { describe, expect, it } from "vitest";
import { SegmentedText, boundaryEmbed, endEmbed } from "../src/segments.ts";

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
});
