// @vitest-environment happy-dom
// Which text is marked as found. happy-dom has no CSS highlights, so these are stand-ins with the browser's shape;
// apps/playground/e2e/find.spec.ts checks the real ones.
import { createEditor, findText, type Block, type Doc, type EditorController } from "@molat/engine";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";

let registry: Map<string, Set<StaticRange>>;
let view: EditorView | undefined;

beforeEach(() => {
  registry = new Map();
  vi.stubGlobal("CSS", { ...globalThis.CSS, highlights: registry });
  vi.stubGlobal("Highlight", class extends Set<StaticRange> {});
  vi.stubGlobal("StaticRange", class {
    constructor(init: StaticRangeInit) {
      Object.assign(this, init);
    }
  });
});
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function show(doc: Doc): { editor: EditorController; view: EditorView } {
  const editor = createEditor({ doc });
  const mount = document.createElement("div");
  document.body.append(mount);
  const shown = (view = mountView(mount, editor));
  return { editor, view: shown };
}

/** The text under the marks of one highlight. */
function marked(name: "molat-found" | "molat-found-current"): string[] {
  return [...(registry.get(name) ?? [])].map(({ startContainer, startOffset, endContainer, endOffset }) => {
    const range = document.createRange();
    range.setStart(startContainer, startOffset);
    range.setEnd(endContainer, endOffset);
    return range.toString();
  });
}

const doc: Doc = {
  blocks: [
    { id: "a", type: "paragraph", content: [{ text: "a ne" }, { text: "ed", marks: [{ type: "bold" }] }, { text: "le and a needle" }] },
    { id: "b", type: "paragraph", content: [{ text: "one needle" }] },
  ],
};

describe("found text", () => {
  test("is marked across formatting, with the match stepped to apart from the others", () => {
    const { view } = show(doc);
    const matches = view.findText("needle");
    view.showFoundText(matches, matches[1]);
    expect(marked("molat-found")).toEqual(["needle", "needle"]);
    expect(marked("molat-found-current")).toEqual(["needle"]);
    view.showFoundText([]);
    expect(marked("molat-found")).toEqual([]);
    expect(marked("molat-found-current")).toEqual([]);
  });

  test("loses its marks in a block that changed, until it is searched again, and keeps them elsewhere", () => {
    const { editor, view } = show(doc);
    const matches = view.findText("needle");
    view.showFoundText(matches, matches[0]);
    editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "xx" }] }], actor: editor.actor });
    expect(marked("molat-found")).toEqual(["needle"]);
    expect(marked("molat-found-current")).toEqual([]);
    const again = view.findText("needle");
    view.showFoundText(again, again[0]);
    expect(marked("molat-found")).toHaveLength(2);
    expect(marked("molat-found-current")).toEqual(["needle"]);
  });

  test("keeps its marks in a block that changes when it can find them again, also the first match there", () => {
    const { editor, view } = show(doc);
    const findInBlock = (block: Block) => findText({ blocks: [block] }, "one");
    const matches = view.findText("one");
    view.showFoundText(matches, matches[0], findInBlock);
    editor.apply({ ops: [{ type: "insert_inline", blockId: "b", offset: 10, inlines: [{ text: " and one" }] }], actor: editor.actor });
    editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "one " }] }], actor: editor.actor });
    expect(marked("molat-found")).toEqual(["one", "one"]);
    expect(marked("molat-found-current")).toEqual(["one"]);
  });

  test("marks the first 1,000 matches of a block and the one stepped to", () => {
    const { view } = show({ blocks: [{ id: "a", type: "paragraph", content: [{ text: "x ".repeat(3000) }] }] });
    const matches = view.findText("x");
    view.showFoundText(matches, matches[2500]);
    expect(marked("molat-found")).toHaveLength(1000);
    expect(marked("molat-found-current")).toEqual(["x"]);
  });

  test("leaves the marks of another editor on the page alone, also when it goes away", () => {
    const { view: first } = show(doc);
    first.showFoundText(first.findText("one"));
    const { view: second } = show({ blocks: [{ id: "z", type: "paragraph", content: [{ text: "two" }] }] });
    second.showFoundText(second.findText("two"));
    expect(marked("molat-found")).toEqual(["one", "two"]);
    first.destroy();
    expect(marked("molat-found")).toEqual(["two"]);
  });

  test("changes nothing in the page's elements", () => {
    const { view } = show(doc);
    const before = view.dom.innerHTML;
    view.showFoundText(view.findText("needle"));
    expect(view.dom.innerHTML).toBe(before);
  });
});
