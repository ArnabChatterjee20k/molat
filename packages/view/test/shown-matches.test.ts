// @vitest-environment happy-dom
// Search matches are drawn with CSS highlights: ranges over the text, with no change to the document or its elements.
import { createEditor, createTextSearch, type Block, type Doc, type Editor, type TextRange } from "@molat/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";

const win = document.defaultView as unknown as Record<string, unknown>;

/** The parts of the CSS Custom Highlight API the view uses; happy-dom has none of it. */
class FakeHighlight extends Set<{ startContainer: Text; startOffset: number; endContainer: Text; endOffset: number }> {
  priority = 0;
}
class FakeStaticRange {
  constructor(init: object) {
    Object.assign(this, init);
  }
}
let highlights: Map<string, FakeHighlight>;
const views: EditorView[] = [];
const css = win.CSS;

beforeEach(() => {
  highlights = new Map();
  Object.assign(win, { Highlight: FakeHighlight, StaticRange: FakeStaticRange });
  win.CSS = { highlights };
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
  delete win.Highlight;
  delete win.StaticRange;
  win.CSS = css;
});

const p = (id: string, ...content: NonNullable<Block["content"]>): Block => ({ id, type: "paragraph", content });

function mount(...blocks: Block[]) {
  const editor = createEditor({ doc: { blocks } as Doc });
  const el = document.createElement("div");
  document.body.append(el);
  const view = mountView(el, editor, { input: "contenteditable" });
  views.push(view);
  return { editor, el, view };
}

function show(view: EditorView, editor: Editor, text: string, at = 0): TextRange | null {
  const search = createTextSearch({ text });
  const current = search.matchesOf(editor.doc, 100).matches[at] ?? null;
  view.showMatches({ matchesIn: search.matchesIn, current });
  return current;
}

/** The highlighted texts under a name, a "|" where one goes on into another text node. */
const shown = (name: string) =>
  [...(highlights.get(name) ?? [])].map(({ startContainer: start, startOffset, endContainer: end, endOffset }) => (start === end ? start.data.slice(startOffset, endOffset) : `${start.data.slice(startOffset)}|${end.data.slice(0, endOffset)}`));

describe("showMatches", () => {
  it("highlights each match where it is in the text, across marks and after atoms, and the current one apart", () => {
    const { view, editor, el } = mount(p("a", { text: "cat ca" }, { text: "t", marks: [{ type: "bold" }] }, { type: "hard_break" }, { text: "Cat" }), p("b", { text: "dog" }));
    const before = el.innerHTML;
    show(view, editor, "cat", 1);
    expect(shown("molat-match")).toEqual(["cat", "ca|t", "Cat"]);
    expect(shown("molat-current-match")).toEqual(["ca|t"]);
    expect(highlights.get("molat-current-match")!.priority).toBeGreaterThan(highlights.get("molat-match")!.priority);
    expect(el.innerHTML).toBe(before);
    view.showMatches(null);
    expect(highlights.size).toBe(0);
  });

  it("follows an edit at once, in the edited block alone, without a new search", () => {
    const { view, editor } = mount(p("a", { text: "cat" }), p("b", { text: "cat" }));
    show(view, editor, "cat", 1);
    const kept = [...highlights.get("molat-match")!][1];
    editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "cat, " }] }], actor: { kind: "user", id: "peer" } });
    expect(shown("molat-match")).toEqual(["cat", "cat", "cat"]);
    expect([...highlights.get("molat-match")!]).toContain(kept);
    editor.apply({ ops: [{ type: "remove_block", blockId: "b" }], actor: { kind: "user", id: "peer" } });
    show(view, editor, "cat");
    expect(shown("molat-match")).toEqual(["cat", "cat"]);
  });

  it("two views on a page add to the same lists and take away only their own", () => {
    const one = mount(p("a", { text: "one" }));
    const two = mount(p("a", { text: "two" }));
    show(one.view, one.editor, "one");
    show(two.view, two.editor, "two");
    expect(shown("molat-match")).toEqual(["one", "two"]);
    one.view.destroy();
    expect(shown("molat-match")).toEqual(["two"]);
    expect(shown("molat-current-match")).toEqual(["two"]);
  });

  it("highlights a limited number in one block, and always the current one", () => {
    const { view, editor } = mount(p("a", { text: "a".repeat(3000) }), p("b", { text: "a" }));
    const search = createTextSearch({ text: "a" });
    view.showMatches({ matchesIn: search.matchesIn, current: { blockId: "a", from: 2999, to: 3000 } });
    expect(shown("molat-match")).toHaveLength(1001);
    expect([...highlights.get("molat-current-match")!][0]).toMatchObject({ startOffset: 2999, endOffset: 3000 });
    expect(editor.doc.blocks).toHaveLength(2);
  });

  it("does nothing where the browser has no CSS highlights", () => {
    delete win.Highlight;
    const { view, editor } = mount(p("a", { text: "cat" }));
    show(view, editor, "cat");
    editor.command("insertText", { text: "x" });
    expect(highlights.size).toBe(0);
  });
});
