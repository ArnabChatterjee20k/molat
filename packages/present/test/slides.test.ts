import type { Block, Doc } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { slideTitleText, toSlides, type Slide } from "../src/index.ts";

const h = (id: string, level: number, text = id): Block => ({ id, type: "heading", attrs: { level }, content: [{ text }] });
const p = (id: string, text = id): Block => ({ id, type: "paragraph", content: [{ text }] });
const hr = (id: string): Block => ({ id, type: "horizontal_rule" });
const notes = (id: string): Block => ({ id, type: "notes", content: [{ text: `note ${id}` }] });
const doc = (...blocks: Block[]): Doc => ({ blocks });

const shape = (slides: Slide[]) =>
  slides.map((s) => ({ title: s.title?.id ?? null, body: s.body.map((b) => b.id), notes: s.notes.map((b) => b.id), ids: s.blockIds }));

describe("toSlides", () => {
  it("makes one slide per H1, with the heading as title and the blocks after it as body", () => {
    const slides = toSlides(doc(h("a", 1), p("a1"), p("a2"), h("b", 1), p("b1")));
    expect(shape(slides)).toEqual([
      { title: "a", body: ["a1", "a2"], notes: [], ids: ["a", "a1", "a2"] },
      { title: "b", body: ["b1"], notes: [], ids: ["b", "b1"] },
    ]);
    expect(slides.map((s) => [s.index, s.id])).toEqual([
      [0, "a"],
      [1, "b"],
    ]);
  });

  it("puts blocks before the first heading on a slide without a title", () => {
    expect(shape(toSlides(doc(p("lead"), h("a", 1), p("a1"))))).toEqual([
      { title: null, body: ["lead"], notes: [], ids: ["lead"] },
      { title: "a", body: ["a1"], notes: [], ids: ["a", "a1"] },
    ]);
  });

  it("keeps lower headings in the body, and splits at them when the level allows", () => {
    const d = doc(h("a", 1), h("a-sub", 2), p("x"), h("a-deep", 3), p("y"));
    expect(shape(toSlides(d))).toEqual([{ title: "a", body: ["a-sub", "x", "a-deep", "y"], notes: [], ids: ["a", "a-sub", "x", "a-deep", "y"] }]);
    expect(shape(toSlides(d, { headingLevel: 2 })).map((s) => s.title)).toEqual(["a", "a-sub"]);
    expect(shape(toSlides(d, { headingLevel: 3 })).map((s) => s.title)).toEqual(["a", "a-sub", "a-deep"]);
  });

  it("starts a slide at a horizontal rule, which belongs to the slide it starts", () => {
    expect(shape(toSlides(doc(h("a", 1), p("x"), hr("r"), p("y"))))).toEqual([
      { title: "a", body: ["x"], notes: [], ids: ["a", "x"] },
      { title: null, body: ["y"], notes: [], ids: ["r", "y"] },
    ]);
  });

  it("makes one slide from a rule followed by a heading, and none from repeated rules", () => {
    expect(shape(toSlides(doc(p("x"), hr("r1"), hr("r2"), h("b", 1), p("y"))))).toEqual([
      { title: null, body: ["x"], notes: [], ids: ["x"] },
      { title: "b", body: ["y"], notes: [], ids: ["r1", "r2", "b", "y"] },
    ]);
    expect(shape(toSlides(doc(hr("r0"), h("a", 1))))).toEqual([{ title: "a", body: [], notes: [], ids: ["r0", "a"] }]);
  });

  it("leaves rules in the body when splitOnRule is off", () => {
    expect(shape(toSlides(doc(h("a", 1), p("x"), hr("r"), p("y")), { splitOnRule: false }))).toEqual([
      { title: "a", body: ["x", "r", "y"], notes: [], ids: ["a", "x", "r", "y"] },
    ]);
  });

  it("takes speaker notes out of the body", () => {
    expect(shape(toSlides(doc(h("a", 1), p("x"), notes("n1"), p("y"), notes("n2"))))).toEqual([
      { title: "a", body: ["x", "y"], notes: ["n1", "n2"], ids: ["a", "x", "n1", "y", "n2"] },
    ]);
    const custom = toSlides(doc(h("a", 1), { id: "c", type: "speaker_notes" }), { notesType: "speaker_notes" });
    expect(custom[0]!.notes.map((b) => b.id)).toEqual(["c"]);
  });

  it("splits only at top-level headings, not at headings inside other blocks", () => {
    const quote: Block = { id: "q", type: "blockquote", children: [h("inner", 1)] };
    expect(shape(toSlides(doc(h("a", 1), quote)))).toEqual([{ title: "a", body: ["q"], notes: [], ids: ["a", "q"] }]);
  });

  it("reads a heading without a valid level as H1, like the schema's default", () => {
    const bad: Block[] = [
      { id: "none", type: "heading", content: [{ text: "n" }] },
      { id: "str", type: "heading", attrs: { level: "2" }, content: [{ text: "s" }] },
      { id: "big", type: "heading", attrs: { level: 9 }, content: [{ text: "b" }] },
    ];
    expect(toSlides(doc(...bad)).map((s) => s.title?.id)).toEqual(["none", "str", "big"]);
  });

  it("returns no slides for an empty document", () => {
    expect(toSlides(doc())).toEqual([]);
  });

  it("rejects a heading level outside 1 to 6", () => {
    for (const headingLevel of [0, 7, 1.5, Number.NaN]) {
      expect(() => toSlides(doc(p("x")), { headingLevel })).toThrow(RangeError);
    }
  });

  it("gives the title as plain text, without inline atoms", () => {
    const title: Block = { id: "t", type: "heading", attrs: { level: 1 }, content: [{ text: " Q3 " }, { type: "mention", attrs: { id: "u" } }, { text: "plan " }] };
    const [withTitle, without] = toSlides(doc(title, hr("r"), p("x")));
    expect(slideTitleText(withTitle!)).toBe("Q3 plan");
    expect(slideTitleText(without!)).toBe("");
  });
});

const blockArb: fc.Arbitrary<Omit<Block, "id">> = fc.oneof(
  fc.record({ type: fc.constant("heading"), attrs: fc.record({ level: fc.oneof(fc.integer({ min: 1, max: 6 }), fc.constant(0), fc.constant("x")) }) }),
  fc.constant({ type: "paragraph" }),
  fc.constant({ type: "horizontal_rule" }),
  fc.constant({ type: "notes" }),
  fc.constant({ type: "image" }),
);
const docArb = fc.array(blockArb, { maxLength: 60 }).map((blocks): Doc => ({ blocks: blocks.map((b, i) => ({ ...b, id: `b${i}` }) as Block) }));
const optionsArb = fc.record({ headingLevel: fc.integer({ min: 1, max: 6 }), splitOnRule: fc.boolean() });

const levelOf = (b: Block) => {
  const level = b.attrs?.level;
  return typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1;
};

describe("toSlides properties", () => {
  it("puts every block in exactly one slide, in document order, with no empty slide", () => {
    fc.assert(
      fc.property(docArb, optionsArb, (d, options) => {
        const slides = toSlides(d, options);
        expect(slides.flatMap((s) => s.blockIds)).toEqual(d.blocks.map((b) => b.id));
        slides.forEach((s, i) => {
          expect(s.index).toBe(i);
          expect(s.blockIds.length).toBeGreaterThan(0);
          expect(s.id).toBe(s.blockIds[0]);
        });
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("splits exactly at headings at or above the level and at rules", () => {
    fc.assert(
      fc.property(docArb, optionsArb, (d, options) => {
        const isSplit = (b: Block) => (b.type === "heading" && levelOf(b) <= options.headingLevel) || (options.splitOnRule && b.type === "horizontal_rule");
        const byId = new Map(d.blocks.map((b) => [b.id, b]));
        const slides = toSlides(d, options);
        slides.forEach((s, i) => {
          const blocks = s.blockIds.map((id) => byId.get(id)!);
          // Shape: rules, then at most one heading (the title), then no more split blocks.
          let at = 0;
          while (at < blocks.length && options.splitOnRule && blocks[at]!.type === "horizontal_rule") at++;
          if (at < blocks.length && isSplit(blocks[at]!)) {
            expect(s.title).toBe(blocks[at]);
            at++;
          } else {
            expect(s.title).toBeNull();
          }
          expect(blocks.slice(at).some(isSplit)).toBe(false);
          // Every slide after the first starts at a split; every slide but the last has something to show.
          if (i > 0) expect(isSplit(blocks[0]!)).toBe(true);
          if (i < slides.length - 1) expect(s.title !== null || s.body.length > 0 || s.notes.length > 0).toBe(true);
          // Body and notes are the remaining blocks, by type, in order.
          const rest = blocks.slice(at);
          expect(s.notes).toEqual(rest.filter((b) => b.type === "notes"));
          expect(s.body).toEqual(rest.filter((b) => b.type !== "notes"));
        });
      }),
      { numRuns: propertyRuns() },
    );
  });
});

describe("toSlides on large documents", () => {
  it("splits a 100k-block document within the time budget", () => {
    const blocks: Block[] = [];
    for (let i = 0; i < 100_000; i++) {
      const kind = i % 4;
      blocks.push(kind === 0 ? h(`b${i}`, 1 + (i % 3)) : kind === 1 ? hr(`b${i}`) : kind === 2 ? notes(`b${i}`) : p(`b${i}`));
    }
    const big = doc(...blocks);
    toSlides(big, { headingLevel: 2 }); // warm-up
    const start = performance.now();
    const slides = toSlides(big, { headingLevel: 2 });
    const elapsed = performance.now() - start;
    expect(slides.reduce((n, s) => n + s.blockIds.length, 0)).toBe(100_000);
    expect(elapsed).toBeLessThan(timeBudgetMs());
  });
});
