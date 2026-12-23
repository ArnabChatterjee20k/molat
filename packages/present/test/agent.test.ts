import { createEditor, createSchema, createState, readDoc, runAgentEdit, undo, type Actor, type Block, type BlockSuggestion, type Doc, type EditorState, type Result } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { maxSlideIds, planSlideUpdate, readSlide, slidesOutline, withSpeakerNotes } from "../src/index.ts";

const agent: Actor = { kind: "agent", id: "deck-bot" };
const schema = createSchema(withSpeakerNotes());

const h = (id: string, level: number, text = id): Block => ({ id, type: "heading", attrs: { level }, content: [{ text }] });
const p = (id: string, text = id): Block => ({ id, type: "paragraph", content: [{ text }] });
const hr = (id: string): Block => ({ id, type: "horizontal_rule" });
const notes = (id: string): Block => ({ id, type: "notes", children: [p(`${id}-p`, `note ${id}`)] });
const list = (id: string): Block => ({ id, type: "bullet_list", children: [{ id: `${id}-i`, type: "list_item", children: [p(`${id}-ip`, "item")] }] });
const stateOf = (...blocks: Block[]): EditorState => createState({ schema, doc: { blocks } });

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}
function errorCode(result: Result<unknown>): string {
  return result.ok ? "ok" : result.error.code;
}
const ids = (doc: Doc) => doc.blocks.map((block) => block.id);

/** Reads the slide, plans the update with what the read returned, and applies it. */
function update(state: EditorState, index: number, change: Record<string, unknown>) {
  const read = value(readSlide(state.doc, { index, ...change }));
  const request = value(planSlideUpdate(state.doc, { index, ...change, expectedBlocks: read.expectedBlocks }));
  return value(runAgentEdit(state, request, agent)).state;
}

describe("slidesOutline", () => {
  it("lists each slide with its index, title, block ids and whether it has notes", () => {
    const { doc } = stateOf(h("a", 1, "Intro"), p("a1"), notes("n1"), h("b", 1, "Next"), p("b1"));
    const outline = value(slidesOutline(doc));
    expect(outline.total).toBe(2);
    expect(outline.slides).toEqual([
      { index: 0, id: "a", title: "Intro", titleBlockId: "a", bodyBlockIds: ["a1"], blockIds: ["a", "a1", "n1"], hasNotes: true },
      { index: 1, id: "b", title: "Next", titleBlockId: "b", bodyBlockIds: ["b1"], blockIds: ["b", "b1"], hasNotes: false },
    ]);
  });

  it("makes one untitled slide of a document with no headings", () => {
    const { doc } = stateOf(p("x"), p("y"));
    expect(value(slidesOutline(doc)).slides).toEqual([{ index: 0, id: "x", title: "", titleBlockId: null, bodyBlockIds: ["x", "y"], blockIds: ["x", "y"], hasNotes: false }]);
  });

  it("splits at horizontal rules, and the options change the split", () => {
    const { doc } = stateOf(h("a", 1), p("a1"), hr("r"), p("b1"), h("c", 2), p("c1"));
    expect(value(slidesOutline(doc)).slides.map((slide) => slide.blockIds)).toEqual([["a", "a1"], ["r", "b1", "c", "c1"]]);
    expect(value(slidesOutline(doc, { splitOnRule: false })).slides.map((slide) => slide.blockIds)).toEqual([["a", "a1", "r", "b1", "c", "c1"]]);
    expect(value(slidesOutline(doc, { headingLevel: 2 })).slides.map((slide) => slide.title)).toEqual(["a", "", "c"]);
  });

  it("splits a document with one title at its sections, and says at which level", () => {
    const { doc } = stateOf(h("t", 1), h("a", 2), p("a1"), h("b", 2));
    const outline = value(slidesOutline(doc));
    expect(outline.headingLevel).toBe(2);
    expect(outline.slides.map((slide) => slide.id)).toEqual(["t", "a", "b"]);
    expect(value(slidesOutline(doc, { headingLevel: 1 }))).toMatchObject({ headingLevel: 1, total: 1 });
    expect(value(readSlide(doc, { index: 1 })).body.map((block) => block.id)).toEqual(["a1"]);
  });

  it("pages with from and limit, and refuses bad requests with invalid_request", () => {
    const { doc } = stateOf(h("a", 1), h("b", 1), h("c", 1));
    const first = value(slidesOutline(doc, { limit: 2 }));
    expect(first.slides.map((slide) => slide.id)).toEqual(["a", "b"]);
    expect(first.next).toBe(2);
    const last = value(slidesOutline(doc, { from: 2, limit: 2 }));
    expect(last.slides.map((slide) => slide.id)).toEqual(["c"]);
    expect(last.next).toBeUndefined();
    for (const bad of [{ from: -1 }, { limit: 0 }, { limit: 501 }, { headingLevel: 7 }, { splitOnRule: "yes" }, { notesType: "" }, [] as unknown as object]) {
      expect(errorCode(slidesOutline(doc, bad as Record<string, unknown>)), JSON.stringify(bad)).toBe("invalid_request");
    }
  });

  it("ends a page before its block ids pass the limit, and cuts a slide with more", () => {
    const slide = (name: string, size: number) => [h(name, 1), ...Array.from({ length: size - 1 }, (_, i) => p(`${name}${i}`))];
    const { doc } = stateOf(...slide("a", 300), ...slide("b", 300), ...slide("c", maxSlideIds + 100));
    const first = value(slidesOutline(doc));
    expect(first.slides.map((entry) => entry.id)).toEqual(["a"]);
    expect(first.next).toBe(1);
    expect(first.slides[0]!.idsTruncated).toBeUndefined();
    const second = value(slidesOutline(doc, { from: 1 }));
    expect(second.slides.map((entry) => entry.id)).toEqual(["b"]);
    const last = value(slidesOutline(doc, { from: 2 }));
    expect(last.next).toBeUndefined();
    const [big] = last.slides;
    expect(big).toMatchObject({ id: "c", idsTruncated: true });
    expect(big!.blockIds).toHaveLength(maxSlideIds);
    // The body lists the same blocks as blockIds after the title, and nothing past the cut.
    expect(big!.bodyBlockIds).toEqual(big!.blockIds.slice(1));
  });

  it("outlines a notes-only document as one slide", () => {
    expect(value(slidesOutline(stateOf(notes("n")).doc)).slides).toMatchObject([{ blockIds: ["n"], hasNotes: true, title: "" }]);
  });
});

describe("readSlide", () => {
  it("returns the title, body and notes blocks with hashes, and the hashes an update needs", () => {
    const { doc } = stateOf(h("a", 1, "Intro"), list("l"), notes("n1"), h("b", 1));
    const read = value(readSlide(doc, { index: 0 }));
    expect(read.title).toMatchObject({ id: "a", text: "Intro" });
    expect(read.body.map((block) => block.id)).toEqual(["l"]);
    expect(read.notes.map((block) => block.id)).toEqual(["n1"]);
    expect(read.isTruncated).toBe(false);
    // The title, the body and what is nested in the body; not the notes.
    expect(Object.keys(read.expectedBlocks).sort()).toEqual(["$root", "a", "l", "l-i", "l-ip"]);
  });

  it("says when there is no such slide, and refuses a bad index", () => {
    const { doc } = stateOf(h("a", 1));
    expect(errorCode(readSlide(doc, { index: 1 }))).toBe("slide_not_found");
    for (const index of [-1, 1.5, "0", undefined]) expect(errorCode(readSlide(doc, { index: index as number }))).toBe("invalid_request");
  });
});

describe("planSlideUpdate", () => {
  it("replaces the body, keeps the title, the notes and the rules, and is one undo step", () => {
    const before = stateOf(h("a", 1, "Intro"), p("a1"), p("a2"), notes("n1"), h("b", 1), p("b1"));
    const after = update(before, 0, { body: [{ type: "paragraph", content: [{ text: "new one" }] }, { type: "paragraph", content: [{ text: "new two" }] }] });
    expect(after.doc.blocks.map((block) => block.type)).toEqual(["heading", "paragraph", "paragraph", "notes", "heading", "paragraph"]);
    expect(ids(after.doc)).toEqual(expect.arrayContaining(["a", "n1", "b", "b1"]));
    expect(value(slidesOutline(after.doc)).slides.map((slide) => slide.hasNotes)).toEqual([true, false]);
    const body = value(readSlide(after.doc, { index: 0 })).body.map((block) => block.text);
    expect(body).toEqual(["new one", "new two"]);
    // One undo brings back the whole slide.
    const undone = value(undo(after, agent));
    expect(undone.state.doc).toEqual(before.doc);
  });

  it("keeps ids the agent gives, and gives fresh ones to blocks without", () => {
    const before = stateOf(h("a", 1), p("a1"));
    const after = update(before, 0, { body: [{ id: "mine", type: "paragraph", content: [{ text: "x" }] }, { type: "paragraph", content: [] }] });
    const [, mine, fresh] = after.doc.blocks;
    expect(mine!.id).toBe("mine");
    expect(fresh!.id).toMatch(/^[0-9a-z]{8}$/);
  });

  it("replaces the title text and keeps its level, and one undo restores it", () => {
    const before = stateOf(h("a", 2, "Old title"), p("a1"));
    // A level 2 heading is a title when the deck splits at level 2.
    const after = update(before, 0, { title: "New title", headingLevel: 2 });
    expect(after.doc.blocks[0]).toMatchObject({ id: "a", type: "heading", attrs: { level: 2 }, content: [{ text: "New title" }] });
    expect(after.doc.blocks[1]).toEqual(before.doc.blocks[1]);
    expect(value(undo(after, agent)).state.doc).toEqual(before.doc);
  });

  it("changes title and body together in one undo step", () => {
    const before = stateOf(p("lead"), h("a", 1, "Old"), p("a1"), p("a2"));
    const after = update(before, 1, { title: "New", body: [{ type: "paragraph", content: [{ text: "only" }] }] });
    expect(after.doc.blocks.map((block) => (block.content?.[0] as { text: string } | undefined)?.text)).toEqual(["lead", "New", "only"]);
    expect(value(undo(after, agent)).state.doc).toEqual(before.doc);
  });

  it("adds a heading at the start of a slide that has no title", () => {
    const before = stateOf(p("x"), p("y"));
    const after = update(before, 0, { title: "Welcome" });
    expect(after.doc.blocks.map((block) => block.type)).toEqual(["heading", "paragraph", "paragraph"]);
    expect(value(slidesOutline(after.doc)).slides.map((slide) => slide.title)).toEqual(["Welcome"]);
    expect(value(undo(after, agent)).state.doc).toEqual(before.doc);
  });

  it("clears the body with an empty list, and fills an empty body after the title", () => {
    const before = stateOf(h("a", 1), p("a1"), hr("r"), h("b", 1));
    const cleared = update(before, 0, { body: [] });
    expect(ids(cleared.doc)).toEqual(["a", "r", "b"]);
    const filled = update(cleared, 1, { body: [{ type: "paragraph", content: [{ text: "under b" }] }] });
    expect(filled.doc.blocks.map((block) => block.type)).toEqual(["heading", "horizontal_rule", "heading", "paragraph"]);
  });

  it("updates a slide that follows a horizontal rule without touching the rule", () => {
    const before = stateOf(h("a", 1), p("a1"), hr("r"), p("b1"), p("b2"));
    const after = update(before, 1, { body: [{ type: "paragraph", content: [{ text: "second" }] }] });
    expect(after.doc.blocks.map((block) => block.id).slice(0, 3)).toEqual(["a", "a1", "r"]);
    expect(after.doc.blocks).toHaveLength(4);
  });

  it("replaces a body block that holds nested blocks", () => {
    const before = stateOf(h("a", 1), list("l"));
    const after = update(before, 0, { body: [{ type: "paragraph", content: [{ text: "flat" }] }] });
    expect(after.doc.blocks.map((block) => block.type)).toEqual(["heading", "paragraph"]);
  });

  it("refuses a body block that would start a slide or hold notes", () => {
    const { doc } = stateOf(h("a", 1), p("a1"));
    const expectedBlocks = value(readSlide(doc, { index: 0 })).expectedBlocks;
    for (const block of [{ type: "heading", attrs: { level: 1 }, content: [] }, { type: "horizontal_rule" }, { type: "notes", children: [] }]) {
      expect(errorCode(planSlideUpdate(doc, { index: 0, body: [block], expectedBlocks })), block.type).toBe("invalid_request");
    }
    // A lower heading stays on the slide.
    expect(errorCode(planSlideUpdate(doc, { index: 0, body: [{ type: "heading", attrs: { level: 2 }, content: [] }], expectedBlocks }))).toBe("ok");
  });

  it("is refused when the slide changed since it was read, or the hashes were left out", () => {
    const before = stateOf(h("a", 1), p("a1"));
    const read = value(readSlide(before.doc, { index: 0 }));
    const changed = update(before, 0, { body: [{ type: "paragraph", content: [{ text: "other" }] }] });
    const stale = value(planSlideUpdate(changed.doc, { index: 0, title: "x", expectedBlocks: read.expectedBlocks }));
    expect(errorCode(runAgentEdit(changed, stale, agent))).toBe("version_conflict");
    const bare = value(planSlideUpdate(before.doc, { index: 0, body: [], expectedBlocks: {} }));
    expect(errorCode(runAgentEdit(before, bare, agent))).toBe("expected_blocks_missing");
  });

  it("a dry run changes nothing", () => {
    const before = stateOf(h("a", 1), p("a1"));
    const read = value(readSlide(before.doc, { index: 0 }));
    const request = value(planSlideUpdate(before.doc, { index: 0, title: "x", dryRun: true, expectedBlocks: read.expectedBlocks }));
    const result = value(runAgentEdit(before, request, agent));
    expect(result.dryRun).toBe(true);
    expect(before.doc.blocks[0]).toMatchObject({ content: [{ text: "a" }] });
  });

  it("refuses to clear the body of an untitled slide, which would merge it into the slide before", () => {
    const before = stateOf(h("a", 1), p("a1"), hr("r"), p("b1"));
    const { expectedBlocks } = value(readSlide(before.doc, { index: 1 }));
    expect(errorCode(planSlideUpdate(before.doc, { index: 1, body: [], expectedBlocks }))).toBe("invalid_request");
    // With a title the slide stays.
    const titled = update(before, 1, { title: "Second", body: [] });
    expect(value(slidesOutline(titled.doc)).slides.map((slide) => slide.title)).toEqual(["a", "Second"]);
  });

  it("refuses a request that changes nothing, a bad title or body, and a missing slide", () => {
    const { doc } = stateOf(h("a", 1), p("a1"));
    expect(errorCode(planSlideUpdate(doc, { index: 0, expectedBlocks: {} }))).toBe("invalid_request");
    expect(errorCode(planSlideUpdate(doc, { index: 0, title: 5 }))).toBe("invalid_request");
    expect(errorCode(planSlideUpdate(doc, { index: 0, title: "x".repeat(1001) }))).toBe("invalid_request");
    expect(errorCode(planSlideUpdate(doc, { index: 0, body: "text" }))).toBe("invalid_request");
    expect(errorCode(planSlideUpdate(doc, { index: 0, body: [5] }))).toBe("invalid_request");
    expect(errorCode(planSlideUpdate(doc, { index: 3, title: "x" }))).toBe("slide_not_found");
  });
});

describe("large slides", () => {
  /** A slide whose body is one list of `items` items, each an item and its paragraph: 1 + 2 × items blocks. */
  const bigSlide = (items: number) => stateOf(h("a", 1, "Big"), { id: "l", type: "bullet_list", children: Array.from({ length: items }, (_, i) => ({ id: `i${i}`, type: "list_item", children: [p(`ip${i}`)] })) }, h("b", 1));

  it("updates the title of a slide holding more than 1,000 blocks", () => {
    const before = bigSlide(600);
    const read = value(readSlide(before.doc, { index: 0 }));
    expect(Object.keys(read.expectedBlocks)).toHaveLength(1000);
    expect(read.expectedBlocks.a).toBeDefined();
    const after = update(before, 0, { title: "Renamed" });
    expect(value(slidesOutline(after.doc)).slides.map((slide) => slide.title)).toEqual(["Renamed", "b"]);
    expect(value(undo(after, agent)).state.doc).toEqual(before.doc);
  });

  it("refuses to replace a body too large for one update with field body", () => {
    const before = bigSlide(600);
    const read = value(readSlide(before.doc, { index: 0 }));
    const refused = planSlideUpdate(before.doc, { index: 0, body: [{ type: "paragraph", content: [] }], expectedBlocks: read.expectedBlocks });
    expect(refused.ok ? null : refused.error).toMatchObject({ code: "too_large", details: { field: "body" } });
  });

  it("replaces the largest body one update holds, and refuses one block more", () => {
    const slideOf = (count: number) => stateOf(h("a", 1), ...Array.from({ length: count }, (_, i) => p(`p${i}`)), h("b", 1));
    // $root, the title and 998 body blocks fill the 1,000 hashes an edit may give.
    const after = update(slideOf(998), 0, { body: [{ type: "paragraph", content: [{ text: "one" }] }] });
    expect(after.doc.blocks.map((block) => block.type)).toEqual(["heading", "paragraph", "heading"]);
    const over = slideOf(999);
    const read = value(readSlide(over.doc, { index: 0 }));
    const refused = planSlideUpdate(over.doc, { index: 0, body: [], expectedBlocks: read.expectedBlocks });
    expect(refused.ok ? null : refused.error).toMatchObject({ code: "too_large", details: { field: "body" } });
  });

  it("refuses a body whose old and new blocks pass the op limit with field body", () => {
    const before = stateOf(h("a", 1), ...Array.from({ length: 500 }, (_, i) => p(`p${i}`)));
    const read = value(readSlide(before.doc, { index: 0 }));
    const body = Array.from({ length: 501 }, () => ({ type: "paragraph", content: [] }));
    const refused = planSlideUpdate(before.doc, { index: 0, body, expectedBlocks: read.expectedBlocks });
    expect(refused.ok ? null : refused.error).toMatchObject({ code: "too_large", details: { field: "body" } });
    // 500 old and 500 new fit.
    const fits = update(before, 0, { body: body.slice(1) });
    expect(fits.doc.blocks).toHaveLength(501);
  });
});

describe("worst-case input", () => {
  /** Runs once to warm up, then times the fastest of three runs. */
  function timed<T>(run: () => T): { ms: number; result: T } {
    run();
    const { ms, value } = timeFastest(run);
    return { ms, result: value };
  }

  it("outlines, reads and plans against 50,000 slides within the time budget", () => {
    const blocks: Block[] = [];
    for (let i = 0; i < 50_000; i++) blocks.push(h(`h${i}`, 1, "t"), p(`p${i}`, "x"));
    const doc: Doc = { blocks };
    const outline = timed(() => value(slidesOutline(doc, { from: 49_990 })));
    expect(outline.result.slides).toHaveLength(10);
    expect(outline.ms).toBeLessThan(timeBudgetMs());
    const read = timed(() => value(readSlide(doc, { index: 49_999 })));
    expect(read.ms).toBeLessThan(timeBudgetMs());
    const plan = timed(() => value(planSlideUpdate(doc, { index: 49_999, body: [{ type: "paragraph", content: [] }], expectedBlocks: read.result.expectedBlocks })));
    expect(plan.ms).toBeLessThan(timeBudgetMs());
  });

  it("reads a slide of 100,000 blocks, cut off at the read limit", () => {
    const blocks: Block[] = [h("a", 1)];
    for (let i = 0; i < 100_000; i++) blocks.push(p(`p${i}`, "x"));
    const { ms, result } = timed(() => value(readSlide({ blocks }, { index: 0 })));
    expect(result.isTruncated).toBe(true);
    expect(result.body.length + 1).toBe(500);
    expect(result.slide.blockIds).toHaveLength(maxSlideIds);
    expect(result.slide.idsTruncated).toBe(true);
    expect(Object.keys(result.expectedBlocks)).toHaveLength(1000);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses a body nested 100,000 deep and a body of 100,000 blocks with the package's errors", () => {
    const { doc } = stateOf(h("a", 1), p("a1"));
    let deep: Record<string, unknown> = { type: "paragraph", content: [] };
    for (let i = 0; i < 100_000; i++) deep = { type: "blockquote", children: [deep] };
    const nested = timed(() => planSlideUpdate(doc, { index: 0, body: [deep], expectedBlocks: {} }));
    expect(errorCode(nested.result)).toBe("too_deep");
    expect(nested.ms).toBeLessThan(timeBudgetMs());
    const wide = timed(() => planSlideUpdate(doc, { index: 0, body: Array.from({ length: 100_000 }, () => ({ type: "paragraph", content: [] })), expectedBlocks: {} }));
    expect(errorCode(wide.result)).toBe("too_large");
    expect(wide.ms).toBeLessThan(timeBudgetMs());
  });
});

describe("a deck with pending suggestions", () => {
  const author: Actor = { kind: "user", id: "u1" };
  const suggestion = (kind: BlockSuggestion["kind"], more: Partial<BlockSuggestion> = {}): BlockSuggestion => ({ kind, suggestion: "s1", author, ...more });
  const marked = (type: string, text: string) => ({ text, marks: [{ type, attrs: { suggestion: "s2", author } }] }) as unknown as NonNullable<Block["content"]>[number];

  it("is the deck without them, and says which slides have some", () => {
    const state = stateOf(
      h("a", 1),
      { ...p("a1"), content: [{ text: "kept" }, marked("insertion", " new"), marked("deletion", " old")] },
      { ...h("b", 1), suggestion: suggestion("insert") },
      h("c", 1),
      p("c1", "one "),
      { ...p("c2", "line"), suggestion: suggestion("split", { from: "c1" }) },
      h("d", 1),
      p("d1"),
    );
    const outline = value(slidesOutline(state.doc));
    expect(outline.slides.map(({ title, blockIds, hasSuggestions }) => [title, blockIds, hasSuggestions])).toEqual([
      ["a", ["a", "a1"], true],
      ["c", ["c", "c1"], true],
      ["d", ["d", "d1"], undefined],
    ]);
    const first = value(readSlide(state.doc, { index: 0 }));
    expect(first.body.map((block) => block.text)).toEqual(["kept old"]);
    expect(first.slide.hasSuggestions).toBe(true);
    const second = value(readSlide(state.doc, { index: 1 }));
    expect(second.body.map((block) => block.text)).toEqual(["one line"]);
    // Hashes and places are those of the stored blocks, so an edit made with them applies.
    const stored = value(readDoc(state.doc, { blockIds: ["c1"] })).blocks[0]!;
    expect(second.body[0]).toMatchObject({ hash: stored.hash, index: stored.index });
    expect(value(readSlide(state.doc, { index: 2 })).slide).not.toHaveProperty("hasSuggestions");
  });

  it("updates what has no suggestions, and refuses to replace what has", () => {
    const state = stateOf(h("a", 1), { ...p("a1"), suggestion: suggestion("remove") }, h("b", 1), { ...p("new"), suggestion: suggestion("insert", { suggestion: "s3" }) }, h("c", 1), p("c1"));
    // Another title and another slide stay free to change.
    expect(value(slidesOutline(update(state, 0, { title: "A" }).doc)).slides[0]!.title).toBe("A");
    const after = update(state, 2, { body: [p("c2")] });
    expect(ids(after.doc)).toEqual(["a", "a1", "b", "new", "c", "c2"]);
    for (const index of [0, 1]) expect(errorCode(planSlideUpdate(state.doc, { index, body: [p("x")], expectedBlocks: {} }))).toBe("suggestions_pending");
    const split = stateOf(h("a", 1, "Two "), { ...h("a2", 1, "halves"), suggestion: suggestion("split", { from: "a" }) });
    expect(value(readSlide(split.doc, { index: 0 })).title!.text).toBe("Two halves");
    expect(errorCode(planSlideUpdate(split.doc, { index: 0, title: "x", expectedBlocks: {} }))).toBe("suggestions_pending");
  });

  it("shows a moved block where it was, and gives no place for a title before a body moved away", () => {
    const spot: Block = { id: "s", type: "paragraph", content: [], suggestion: suggestion("remove", { moved: "m" }) };
    const moved: Block = { ...p("m"), suggestion: suggestion("move", { from: "s" }) };
    const quoted = stateOf(h("a", 1), { id: "q", type: "blockquote", children: [p("k"), spot] }, hr("r"), moved, p("z"));
    expect(value(slidesOutline(quoted.doc)).slides.map((slide) => slide.bodyBlockIds)).toEqual([["q"], ["z"]]);
    expect(value(readSlide(quoted.doc, { index: 0 })).body[0]!.children).toEqual(["k", "m"]);
    expect(errorCode(planSlideUpdate(quoted.doc, { index: 0, body: [p("nb")], expectedBlocks: {} }))).toBe("suggestions_pending");
    const away = stateOf(spot, h("a", 1), { id: "q", type: "blockquote", children: [p("k"), moved] });
    expect(errorCode(planSlideUpdate(away.doc, { index: 0, title: "x", expectedBlocks: {} }))).toBe("suggestions_pending");
  });

  describe("whose heading and first block are suggested to go into a quote", () => {
    /** The document after a person in suggestion mode turned the blocks from `from` to `to` into a quote. */
    const quoted = (blocks: Block[], from: string, to: string): EditorState => {
      const editor = createEditor({ schema, doc: { blocks }, selection: { kind: "text", anchor: { blockId: from, offset: 0 }, head: { blockId: to, offset: 1 } } });
      value(editor.run("setSuggesting", { on: true }));
      value(editor.run("toggleContainer", { type: "blockquote" }));
      return createState({ schema, doc: editor.doc });
    };
    const suggestedSlides = (state: EditorState) => value(slidesOutline(state.doc)).slides.filter((slide) => slide.hasSuggestions).map((slide) => slide.index);

    it("marks that slide, not the one before it, and refuses to replace its parts", () => {
      const state = quoted([h("one", 1), p("a"), h("two", 1), p("z"), p("y"), h("three", 1), p("c")], "two", "z");
      expect(value(slidesOutline(state.doc)).slides.map((slide) => slide.blockIds)).toEqual([["one", "a"], ["two", "z", "y"], ["three", "c"]]);
      expect(suggestedSlides(state)).toEqual([1]);
      expect(value(readSlide(state.doc, { index: 1 })).slide.hasSuggestions).toBe(true);
      for (const change of [{ body: [p("new")] }, { body: [] }, { title: "New" }, { title: "New", body: [p("new")] }]) {
        expect(errorCode(planSlideUpdate(state.doc, { index: 1, ...change, expectedBlocks: {} }))).toBe("suggestions_pending");
      }
      // The slides around it take updates as before.
      expect(value(slidesOutline(update(state, 0, { body: [p("new")] }).doc)).slides[0]!.bodyBlockIds).toEqual(["new"]);
      expect(value(slidesOutline(update(state, 2, { title: "New" }).doc)).slides[2]!.title).toBe("New");
    });

    it("marks every slide the quote takes blocks from", () => {
      expect(suggestedSlides(quoted([h("one", 1), p("a"), p("b"), h("two", 1), p("z"), h("three", 1)], "b", "z"))).toEqual([0, 1]);
      expect(suggestedSlides(quoted([h("one", 1), p("a"), p("b"), h("two", 1)], "a", "b"))).toEqual([0]);
    });

    it("refuses a title for a deck that is only a rule, when the rule went into the quote", () => {
      const spot: Block = { id: "s", type: "paragraph", content: [], suggestion: suggestion("remove", { moved: "r" }) };
      const { doc } = stateOf(spot, { id: "q", type: "blockquote", children: [{ ...hr("r"), suggestion: suggestion("move", { from: "s" }) }], suggestion: suggestion("insert") });
      expect(value(slidesOutline(doc)).slides.map((slide) => [slide.blockIds, slide.hasSuggestions])).toEqual([[["r"], true]]);
      expect(errorCode(planSlideUpdate(doc, { index: 0, title: "New", expectedBlocks: {} }))).toBe("suggestions_pending");
    });

    it("refuses a title for a slide without one whose only block went into the quote", () => {
      const state = quoted([h("one", 1), hr("r"), p("x"), h("two", 1)], "x", "x");
      expect(suggestedSlides(state)).toEqual([1]);
      expect(errorCode(planSlideUpdate(state.doc, { index: 1, title: "New", expectedBlocks: {} }))).toBe("suggestions_pending");
    });
  });

  it("keeps to the slide a block came from when it is suggested to move among another slide's blocks", () => {
    const spot: Block = { id: "s", type: "paragraph", content: [], suggestion: suggestion("remove", { moved: "m" }) };
    const moved: Block = { ...p("m"), suggestion: suggestion("move", { from: "s" }) };
    const { doc } = stateOf(h("a", 1), moved, { ...p("new"), suggestion: suggestion("insert", { suggestion: "s3" }) }, h("b", 1), hr("r"), spot);
    // The new block is on slide 0; the block that was moved up next to it is still slide 2's.
    expect(value(slidesOutline(doc)).slides.map((slide) => [slide.blockIds, slide.hasSuggestions])).toEqual([[["a"], true], [["b"], undefined], [["r", "m"], true]]);
    // A title for slide 2 would land on slide 0, before the moved block.
    expect(errorCode(planSlideUpdate(doc, { index: 2, title: "New", expectedBlocks: {} }))).toBe("suggestions_pending");
  });

  it("marks the slide a block was suggested to be moved from, also when it went into a block of another slide", () => {
    const spot: Block = { id: "s", type: "paragraph", content: [], suggestion: suggestion("remove", { moved: "m" }) };
    const moved: Block = { ...p("m"), suggestion: suggestion("move", { from: "s" }) };
    const { doc } = stateOf(h("a", 1), spot, h("b", 1), h("c", 1), { id: "q", type: "blockquote", children: [p("k"), moved] });
    expect(value(slidesOutline(doc)).slides.map((slide) => [slide.blockIds, slide.hasSuggestions])).toEqual([[["a", "m"], true], [["b"], undefined], [["c", "q"], true]]);
    for (const index of [0, 2]) expect(errorCode(planSlideUpdate(doc, { index, body: [], expectedBlocks: {} }))).toBe("suggestions_pending");
  });

  it("outlines, reads and plans against 8,000 suggested blocks within the time budget", () => {
    const { doc } = stateOf(...Array.from({ length: 4000 }, (_, i) => [h(`h${i}`, 1), { ...p(`p${i}`), suggestion: suggestion("insert", { suggestion: `i${i}` }) }, { ...p(`q${i}`), suggestion: suggestion("set", { suggestion: `t${i}`, previous: { blockType: "heading", attrs: { level: 2 } } }) }]).flat());
    const calls: readonly (() => Result<unknown>)[] = [() => slidesOutline(doc), () => readSlide(doc, { index: 2000 }), () => planSlideUpdate(doc, { index: 2000, title: "x", expectedBlocks: {} })];
    for (const call of calls) {
      expect(call().ok).toBe(true);
      expect(timeFastest(call).ms).toBeLessThan(timeBudgetMs());
    }
  });
});

describe("planSlideUpdate without a headingLevel", () => {
  const heading = (level: number, text: string) => ({ type: "heading", attrs: { level }, content: [{ text }] });
  const one = () => stateOf(h("t", 1), p("x"));
  const plan = (state: EditorState, index: number, change: Record<string, unknown>) =>
    planSlideUpdate(state.doc, { index, ...change, expectedBlocks: value(readSlide(state.doc, { index })).expectedBlocks });

  it("refuses body headings that would make the document split at them, unless the level is given", () => {
    const body = [heading(2, "Pros"), heading(2, "Cons")];
    const refused = plan(one(), 0, { body });
    expect(refused.ok ? null : refused.error).toMatchObject({ code: "invalid_request", fix: expect.stringContaining("headingLevel: 1") });
    expect(value(slidesOutline(update(one(), 0, { body, headingLevel: 1 }).doc, { headingLevel: 1 })).total).toBe(1);
  });

  it("takes headings below the level, and gives a slide without a title one at the level", () => {
    const state = stateOf(h("t", 1), h("a", 2), p("a1"), h("b", 2), hr("r"), p("x"));
    const headings = update(state, 1, { body: [heading(3, "Pros"), heading(3, "Cons")] });
    expect(value(slidesOutline(headings.doc)).slides.map((slide) => slide.title)).toEqual(["t", "a", "b", ""]);
    const titled = update(state, 3, { title: "Questions" });
    expect(value(slidesOutline(titled.doc)).slides.map((slide) => slide.title)).toEqual(["t", "a", "b", "Questions"]);
    expect(titled.doc.blocks.find((block) => block.content?.[0] && (block.content[0] as { text?: string }).text === "Questions")?.attrs?.level).toBe(2);
  });
});
