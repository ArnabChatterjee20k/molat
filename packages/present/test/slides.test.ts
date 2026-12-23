import type { Block, Doc } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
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

  it("folds a trailing rule into the last slide instead of ending on a blank slide", () => {
    expect(shape(toSlides(doc(h("a", 1), p("x"), hr("r"))))).toEqual([{ title: "a", body: ["x"], notes: [], ids: ["a", "x", "r"] }]);
    expect(shape(toSlides(doc(h("a", 1), hr("r1"), notes("n"), hr("r2"))))).toEqual([{ title: "a", body: [], notes: ["n"], ids: ["a", "r1", "n", "r2"] }]);
  });

  it("gives notes on a slide of their own to the next slide, or the previous one at the end", () => {
    expect(shape(toSlides(doc(notes("n0"), h("a", 1), p("x"))))).toEqual([{ title: "a", body: ["x"], notes: ["n0"], ids: ["n0", "a", "x"] }]);
    expect(shape(toSlides(doc(h("a", 1), p("x"), hr("r"), notes("n1"), h("b", 1), p("y"))))).toEqual([
      { title: "a", body: ["x"], notes: [], ids: ["a", "x", "r"] },
      { title: "b", body: ["y"], notes: ["n1"], ids: ["n1", "b", "y"] },
    ]);
    expect(shape(toSlides(doc(h("a", 1), p("x"), hr("r"), notes("n2"))))).toEqual([{ title: "a", body: ["x"], notes: ["n2"], ids: ["a", "x", "r", "n2"] }]);
  });

  it("makes one slide holding every block when nothing in the document is for the audience", () => {
    expect(shape(toSlides(doc(hr("r1"), hr("r2"))))).toEqual([{ title: null, body: [], notes: [], ids: ["r1", "r2"] }]);
    expect(shape(toSlides(doc(notes("n1"), hr("r"), notes("n2"))))).toEqual([{ title: null, body: [], notes: ["n1", "n2"], ids: ["n1", "r", "n2"] }]);
  });

  it("names a slide by its title, else its first block on screen, so removing a separator keeps the id", () => {
    const before = toSlides(doc(p("x"), hr("r"), h("b", 1), p("y")));
    expect(before.map((s) => s.id)).toEqual(["x", "b"]);
    const after = toSlides(doc(p("x"), h("b", 1), p("y")));
    expect(after.map((s) => s.id)).toEqual(["x", "b"]);
    expect(toSlides(doc(p("x"), hr("r"), p("y"))).map((s) => s.id)).toEqual(["x", "y"]);
    expect(toSlides(doc(hr("r"), p("y"))).map((s) => s.id)).toEqual(["y"]);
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

  it.each([
    ["one title and sections: a title slide and one slide for each section", [h("t", 1), p("x"), h("a", 2), h("a1", 3), h("a2", 3), h("b", 2)], ["t", "a", "b"]],
    ["several H1s: one slide each, their H2s in the body", [h("a", 1), h("a1", 2), h("a2", 2), h("b", 1), h("b1", 2)], ["a", "b"]],
    ["sections without a title", [p("x"), h("a", 2), h("b", 2)], [undefined, "a", "b"]],
    ["one title, one chapter and its sections", [h("t", 1), h("c", 2), h("a", 3), h("b", 3)], ["t", "c", "a", "b"]],
    ["no level more than once: level 1", [h("t", 1), h("a", 2), h("b", 3)], ["t"]],
    ["headings inside other blocks and in notes don't count", [h("t", 1), h("a", 2), { id: "q", type: "blockquote", children: [h("i", 2)] }, { id: "n", type: "notes", children: [h("j", 2)] }], ["t"]],
    ["a heading that is only suggested doesn't count", [h("t", 1), h("a", 2), { ...h("b", 2), suggestion: { kind: "insert", suggestion: "s", author: { kind: "agent", id: "x" } } } as Block], ["t"]],
  ] as [string, Block[], (string | undefined)[]][])("without a level, starts slides at the highest level used more than once: %s", (_name, blocks, titles) => {
    expect(toSlides(doc(...blocks)).map((slide) => slide.title?.id)).toEqual(titles);
  });

  it("keeps to a level that is given, whatever the document has", () => {
    expect(toSlides(doc(h("t", 1), h("a", 2), h("b", 2)), { headingLevel: 1 }).map((slide) => slide.title?.id)).toEqual(["t"]);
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
  const isSplitHeading = (b: Block, level: number) => b.type === "heading" && levelOf(b) <= level;
  const isAudience = (b: Block, options: { splitOnRule: boolean }) => b.type !== "notes" && !(options.splitOnRule && b.type === "horizontal_rule");

  it("puts every block in exactly one slide, in document order, and shows the audience no blank slide", () => {
    fc.assert(
      fc.property(docArb, optionsArb, (d, options) => {
        const slides = toSlides(d, options);
        expect(slides.flatMap((s) => s.blockIds)).toEqual(d.blocks.map((b) => b.id));
        const hasAudienceBlocks = d.blocks.some((b) => isAudience(b, options));
        if (!hasAudienceBlocks && d.blocks.length > 0) {
          // Only rules and notes: one slide holds them all, the only slide allowed to show nothing.
          expect(slides).toHaveLength(1);
          expect(slides[0]!.title).toBeNull();
          expect(slides[0]!.body).toEqual([]);
          return;
        }
        slides.forEach((s, i) => {
          expect(s.index).toBe(i);
          expect(s.title !== null || s.body.length > 0).toBe(true);
          expect(s.id).toBe((s.title ?? s.body[0])!.id);
        });
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("splits between two blocks on screen exactly at a split heading or a rule between them", () => {
    fc.assert(
      fc.property(docArb, optionsArb, (d, options) => {
        const slides = toSlides(d, options);
        const slideOf = new Map<string, number>();
        slides.forEach((s, i) => s.blockIds.forEach((id) => slideOf.set(id, i)));
        let previous: number | undefined;
        let ruleSince = false;
        d.blocks.forEach((b, at) => {
          if (options.splitOnRule && b.type === "horizontal_rule") ruleSince = true;
          if (!isAudience(b, options)) return;
          if (previous !== undefined) {
            const splits = isSplitHeading(b, options.headingLevel) || ruleSince;
            expect(slideOf.get(b.id) !== slideOf.get(d.blocks[previous]!.id), `at ${at}`).toBe(splits);
          }
          previous = at;
          ruleSince = false;
        });
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("shapes each slide as notes and rules, at most one title, then a body without split blocks", () => {
    fc.assert(
      fc.property(docArb, optionsArb, (d, options) => {
        const byId = new Map(d.blocks.map((b) => [b.id, b]));
        for (const s of toSlides(d, options)) {
          const blocks = s.blockIds.map((id) => byId.get(id)!);
          const headings = blocks.filter((b) => isSplitHeading(b, options.headingLevel));
          expect(headings.length).toBeLessThanOrEqual(1);
          expect(s.title).toBe(headings[0] ?? null);
          if (s.title) {
            // Only notes and rules come before the title (notes from a slide of their own move here).
            expect(blocks.slice(0, blocks.indexOf(s.title)).every((b) => !isAudience(b, options))).toBe(true);
          }
          expect(s.notes).toEqual(blocks.filter((b) => b.type === "notes"));
          expect(s.body).toEqual(blocks.filter((b) => b !== s.title && isAudience(b, options)));
        }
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
    const big: Doc = { blocks };
    toSlides(big, { headingLevel: 2 }); // warm-up
    const { ms, value: slides } = timeFastest(() => toSlides(big, { headingLevel: 2 }));
    expect(slides.reduce((n, s) => n + s.blockIds.length, 0)).toBe(100_000);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("folds 100k notes and rules with nothing on screen within the time budget", () => {
    const blocks: Block[] = [];
    for (let i = 0; i < 100_000; i++) blocks.push(i % 2 ? notes(`b${i}`) : hr(`b${i}`));
    const shapes: Doc[] = [{ blocks }, { blocks: [h("t", 1), ...blocks.slice(0, 50_000)] }, { blocks: [...blocks.slice(0, 50_000), h("t", 1)] }];
    for (const big of shapes) {
      toSlides(big); // warm-up
      const { ms, value: slides } = timeFastest(() => toSlides(big));
      expect(slides.reduce((n, s) => n + s.blockIds.length, 0)).toBe(big.blocks.length);
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });
});

it("shows the document without its pending suggestions, a moved block where it was (#543, #541)", () => {
  const author = { kind: "user", id: "u1" } as const;
  const spot = (id: string): Block => ({ ...p(id, ""), content: [], suggestion: { kind: "remove", suggestion: "s1", author, moved: "m" } });
  const moved: Block = { ...p("m"), suggestion: { kind: "move", suggestion: "s1", author, from: "s" } };
  expect(shape(toSlides(doc(h("a", 1), spot("s"), hr("r"), moved, { id: "q", type: "blockquote", children: [spot("t")] })))).toEqual(shape(toSlides(doc(h("a", 1), p("m"), hr("r")))));
  const typed = { text: " typed", marks: [{ type: "insertion", attrs: { suggestion: "s2", author } }] };
  const suggested = doc({ ...h("a", 1), content: [{ text: "a" }, typed] }, { ...h("b", 1), suggestion: { kind: "insert", suggestion: "s3", author } }, p("c"), { ...p("d", "tail"), suggestion: { kind: "split", suggestion: "s4", author, from: "c" } });
  expect(toSlides(suggested)).toEqual(toSlides(doc(h("a", 1), p("c", "ctail"))));
});
