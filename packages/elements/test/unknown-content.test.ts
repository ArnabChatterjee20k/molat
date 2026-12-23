// @vitest-environment happy-dom
// <molat-editor> showing a document with content its schema doesn't know (from a newer client).
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditor, createSchema, defaultSchemaSpec, type Block, type Doc } from "@molat/engine";
import "../src/editor.ts";
import type { MolatEditor } from "../src/editor.ts";

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

/** How long after mount the notice is filled: long enough for screen readers to register the empty region. */
const NOTICE_FILL_DELAY = 150;
const NOTICE = "This document contains content this editor can't display; it is kept unchanged.";

const callout: Block = { id: "c", type: "callout_v9", attrs: { tone: "warn" }, children: [{ id: "cp", type: "paragraph", content: [{ text: "inside" }] }] };

/** An unknown block, an unknown atom and an unknown mark, with known text around them. */
function newerDoc(): Doc {
  return {
    blocks: [
      { id: "p1", type: "paragraph", content: [{ text: "ab", marks: [{ type: "glow" }] }, { type: "poll", attrs: { q: "?" } }, { text: "cd" }] },
      callout,
      { id: "p2", type: "paragraph", content: [{ text: "end" }] },
    ],
  };
}

function editorWith(doc: Doc): MolatEditor {
  const element = document.createElement("molat-editor");
  document.body.append(element);
  element.doc = doc;
  return element;
}

const notice = (element: MolatEditor) => element.querySelector<HTMLElement>(".molat-unknown-notice");

function type(element: MolatEditor, data: string): void {
  element.view!.dom.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data, bubbles: true, cancelable: true }));
}

function caret(element: MolatEditor, blockId: string, offset: number): void {
  const point = { blockId, offset };
  element.controller!.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: { kind: "text", anchor: point, head: point }, addToHistory: false });
}

describe("<molat-editor> with content its schema doesn't know", () => {
  it("shows it read-only, with a notice that the content is kept, announced politely", () => {
    vi.useFakeTimers();
    const element = editorWith(newerDoc());
    const surface = element.view!.dom;
    expect(surface.querySelector('[data-block-id="c"]')!.hasAttribute("data-molat-unknown")).toBe(true);
    expect(surface.querySelector('[data-atom="poll"]')!.hasAttribute("data-molat-unknown")).toBe(true);
    expect(surface.querySelector('[data-mark="glow"]')!.tagName).toBe("SPAN");
    const region = notice(element)!;
    expect(region.getAttribute("role")).toBe("status");
    // The live region is in the page empty first, and filled once screen readers have registered it.
    expect(region.textContent).toBe("");
    vi.advanceTimersByTime(NOTICE_FILL_DELAY - 1);
    expect(region.textContent).toBe("");
    vi.advanceTimersByTime(1);
    expect(region.textContent).toBe(NOTICE);
    // Outside the text box and after it: it doesn't take focus, and appearing or going moves no text.
    expect(surface.contains(region)).toBe(false);
    expect(surface.nextElementSibling).toBe(region);
  });

  it("shows no notice for a document the schema fully knows", () => {
    vi.useFakeTimers();
    const element = editorWith({ blocks: [{ id: "p", type: "paragraph", content: [{ text: "hi" }] }] });
    vi.advanceTimersByTime(1000);
    expect(notice(element)!.textContent).toBe("");
  });

  it("keeps the text around it editable, ignores typing inside the unknown block, and saves it unchanged", () => {
    vi.useFakeTimers();
    const original = newerDoc();
    const element = editorWith(newerDoc());
    const saved: Doc[] = [];
    element.addEventListener("molat-doc-change", (event) => saved.push(event.detail.doc));
    expect(JSON.parse(element.value)).toEqual(original);

    caret(element, "cp", 3);
    const before = element.doc;
    type(element, "x");
    expect(element.doc).toBe(before);

    caret(element, "p2", 3);
    type(element, "!");
    vi.advanceTimersByTime(1000);
    const doc = JSON.parse(JSON.stringify(saved.at(-1))) as Doc;
    expect(doc).toEqual({ blocks: [original.blocks[0], original.blocks[1], { id: "p2", type: "paragraph", content: [{ text: "end!" }] }] });
    expect(notice(element)!.textContent).toBe(NOTICE);
  });

  it("drops the notice once the unknown content is gone, and shows it when a collaborator adds some", () => {
    vi.useFakeTimers();
    const element = editorWith({ blocks: [callout, { id: "p", type: "paragraph", content: [{ text: "x" }] }] });
    vi.advanceTimersByTime(NOTICE_FILL_DELAY);
    expect(notice(element)!.textContent).toBe(NOTICE);
    const controller = element.controller as ReturnType<typeof createEditor>;
    expect(controller.apply({ ops: [{ type: "remove_block", blockId: "c" }], actor: { kind: "user", id: "local" } }).ok).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(notice(element)!.textContent).toBe("");
    const added = controller.applyRemote({ ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: "n", type: "sticky_note", content: [{ text: "hi" }] } }], actor: { kind: "user", id: "peer" }, addToHistory: false });
    expect(added.ok).toBe(true);
    expect(element.view!.dom.querySelector('[data-block-id="n"]')!.hasAttribute("data-molat-unknown")).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(notice(element)!.textContent).toBe(NOTICE);
  });

  it("reads a controller it was given with the view's schema, and without one shows no notice", () => {
    vi.useFakeTimers();
    const withSchema = document.createElement("molat-editor");
    withSchema.viewOptions = { schema: defaultSchemaSpec };
    withSchema.controller = createEditor({ doc: newerDoc() });
    document.body.append(withSchema);
    vi.advanceTimersByTime(NOTICE_FILL_DELAY);
    expect(notice(withSchema)!.textContent).toBe(NOTICE);
    expect(withSchema.view!.dom.querySelector('[data-block-id="c"]')!.hasAttribute("data-molat-unknown")).toBe(true);

    const without = document.createElement("molat-editor");
    without.controller = createEditor({ doc: newerDoc() });
    document.body.append(without);
    vi.advanceTimersByTime(NOTICE_FILL_DELAY);
    expect(notice(without)!.textContent).toBe("");
  });

  it("keeps reading with the view's schema when viewOptions change after mount, until the view remounts (#283)", () => {
    vi.useFakeTimers();
    const element = document.createElement("molat-editor");
    const controller = createEditor({ doc: newerDoc() });
    element.controller = controller;
    document.body.append(element);
    vi.advanceTimersByTime(NOTICE_FILL_DELAY);
    // No schema: the view shows nothing as unknown, and neither does the notice.
    expect(element.view!.dom.querySelector("[data-molat-unknown]")).toBeNull();
    expect(notice(element)!.textContent).toBe("");
    // A schema set now waits for the next mount; an edit meanwhile must not make the notice disagree with the view.
    element.viewOptions = { schema: defaultSchemaSpec };
    expect(controller.apply({ ops: [{ type: "insert_inline", blockId: "p2", offset: 3, inlines: [{ text: "!" }] }], actor: { kind: "user", id: "local" } }).ok).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(element.view!.dom.querySelector("[data-molat-unknown]")).toBeNull();
    expect(notice(element)!.textContent).toBe("");
    // A new controller remounts the view with the new schema: both see the unknown content.
    element.controller = createEditor({ doc: newerDoc() });
    vi.advanceTimersByTime(NOTICE_FILL_DELAY);
    expect(element.view!.dom.querySelector('[data-block-id="c"]')!.hasAttribute("data-molat-unknown")).toBe(true);
    expect(notice(element)!.textContent).toBe(NOTICE);
  });

  it("reads its own editor's document with the schema that editor was made with", () => {
    vi.useFakeTimers();
    const element = document.createElement("molat-editor");
    element.schema = createSchema({ ...defaultSchemaSpec, blocks: { ...defaultSchemaSpec.blocks, sticky_note: { kind: "text" } }, topLevel: [...defaultSchemaSpec.topLevel, "sticky_note"] });
    document.body.append(element);
    element.doc = { blocks: [{ id: "n", type: "sticky_note", content: [{ text: "hi" }] }] };
    vi.advanceTimersByTime(NOTICE_FILL_DELAY);
    expect(notice(element)!.textContent).toBe("");
    expect(element.view!.dom.querySelector("[data-molat-unknown]")).toBeNull();
    expect(element.view!.dom.textContent).toBe("hi");
  });

  it("takes the notice down with the view", async () => {
    const element = editorWith(newerDoc());
    element.remove();
    await Promise.resolve();
    expect(element.childElementCount).toBe(0);
  });
});

describe("<molat-editor> when something can't be suggested", () => {
  /** An editor in suggestion mode whose one to-do item, "a", already has someone else's suggested tick. */
  function refusing() {
    const element = editorWith({ blocks: [{ id: "list", type: "task_list", children: [{ id: "a", type: "task_item", attrs: { checked: true }, suggestion: { kind: "set", suggestion: "s1", author: { kind: "user", id: "ann" }, previous: { blockType: "task_item" } }, children: [{ id: "text", type: "paragraph", content: [{ text: "alpha" }] }] }] }] });
    vi.advanceTimersByTime(NOTICE_FILL_DELAY);
    element.controller!.run("setSuggesting", { on: true });
    return element;
  }

  it("says why below the text for a while, then shows what was there before", () => {
    vi.useFakeTimers();
    const element = refusing();
    const before = element.doc;
    element.querySelector<HTMLInputElement>('[data-block-id="a"] > input')!.click();
    expect(element.doc).toEqual(before);
    expect(notice(element)!.textContent).toContain("accept or reject");
    expect(notice(element)!.hasAttribute("data-pinned")).toBe(true);
    vi.advanceTimersByTime(8000);
    expect(notice(element)!.textContent).toBe("");
    expect(notice(element)!.hasAttribute("data-pinned")).toBe(false);
  });

  it("stops saying it at the next edit, not only when the typing pauses", () => {
    vi.useFakeTimers();
    const element = refusing();
    element.querySelector<HTMLInputElement>('[data-block-id="a"] > input')!.click();
    expect(notice(element)!.textContent).toContain("accept or reject");
    const result = element.controller!.apply({ ops: [{ type: "insert_inline", blockId: "text", offset: 0, inlines: [{ text: "x" }] }], actor: { kind: "user", id: "me" } });
    expect(result.ok).toBe(true);
    expect(notice(element)!.textContent).toBe("");
  });
});
