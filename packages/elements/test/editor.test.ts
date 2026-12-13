// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Doc, EditorChange } from "@molat/engine";
import { countedController, docText, typeInto } from "../../../test-support/typing.ts";
import { MolatEditor } from "../src/editor.ts";

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

function editorWith(text = "") {
  const counted = countedController(text);
  const editor = document.createElement("molat-editor");
  editor.controller = counted.controller;
  document.body.append(editor);
  return { editor, ...counted };
}

describe("<molat-editor>", () => {
  it("is defined, and renders its controller's document into a text box inside itself", () => {
    const { editor } = editorWith("hello");
    expect(editor).toBeInstanceOf(MolatEditor);
    const surface = editor.querySelector(".molat-editor-surface")!;
    expect(surface.getAttribute("role")).toBe("textbox");
    expect(surface.textContent).toBe("hello");
    expect(editor.view?.dom).toBe(surface);
    expect(editor.getAttribute("role")).toBeNull();
  });

  it("reports every transaction with molat-change", () => {
    const { editor, controller } = editorWith();
    const changes: EditorChange[] = [];
    editor.addEventListener("molat-change", (event) => changes.push(event.detail));
    typeInto(editor, "abc");
    expect(docText(controller.doc)).toBe("abc");
    expect(changes).toHaveLength(3);
    expect(changes.every((change) => change.docChanged)).toBe(true);
  });

  it("reports the document once it has stopped changing for docChangeDelay", () => {
    vi.useFakeTimers();
    const { editor } = editorWith();
    editor.docChangeDelay = 100;
    const docs: Doc[] = [];
    editor.addEventListener("molat-doc-change", (event) => docs.push(event.detail.doc));
    typeInto(editor, "ab");
    vi.advanceTimersByTime(99);
    typeInto(editor, "c");
    vi.advanceTimersByTime(99);
    expect(docs).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(docs.map(docText)).toEqual(["abc"]);
  });

  it("takes doc-change-delay from its attribute", () => {
    vi.useFakeTimers();
    const { editor } = editorWith();
    editor.setAttribute("doc-change-delay", "10");
    const docs: Doc[] = [];
    editor.addEventListener("molat-doc-change", (event) => docs.push(event.detail.doc));
    typeInto(editor, "a");
    vi.advanceTimersByTime(10);
    expect(docs).toHaveLength(1);
  });

  it("prefers a docChangeDelay set on the property over the attribute, and falls back when it's cleared", () => {
    const { editor } = editorWith();
    editor.setAttribute("doc-change-delay", "50");
    expect(editor.docChangeDelay).toBe(50);
    editor.docChangeDelay = 10;
    expect(editor.docChangeDelay).toBe(10);
    editor.docChangeDelay = undefined;
    expect(editor.docChangeDelay).toBe(50);
    editor.removeAttribute("doc-change-delay");
    expect(editor.docChangeDelay).toBe(300);
  });

  it("reports a pending document when it leaves the page, and lets go of its controller", async () => {
    vi.useFakeTimers();
    const { editor, activeSubscriptions } = editorWith();
    const docs: Doc[] = [];
    editor.addEventListener("molat-doc-change", (event) => docs.push(event.detail.doc));
    expect(activeSubscriptions()).toBe(2); // the view and the element
    typeInto(editor, "a");
    editor.remove();
    await Promise.resolve();
    expect(docs.map(docText)).toEqual(["a"]);
    expect(activeSubscriptions()).toBe(0);
    expect(editor.childElementCount).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(docs).toHaveLength(1);
  });

  it("mounts again when it rejoins the page, and swaps views when the controller changes", async () => {
    const { editor, activeSubscriptions } = editorWith("one");
    editor.remove();
    await Promise.resolve();
    expect(activeSubscriptions()).toBe(0);
    document.body.append(editor);
    expect(editor.querySelectorAll(".molat-editor-surface")).toHaveLength(1);
    expect(activeSubscriptions()).toBe(2);

    const next = countedController("two");
    editor.controller = next.controller;
    expect(activeSubscriptions()).toBe(0);
    expect(next.activeSubscriptions()).toBe(2);
    expect(editor.querySelectorAll(".molat-editor-surface")).toHaveLength(1);
    expect(editor.textContent).toBe("two");

    editor.controller = null;
    expect(next.activeSubscriptions()).toBe(0);
    expect(editor.view).toBeNull();
  });

  it("keeps its view when it moves within the page", async () => {
    const { editor, subscriptionsMade } = editorWith("hi");
    const view = editor.view;
    const docs: Doc[] = [];
    editor.addEventListener("molat-doc-change", (event) => docs.push(event.detail.doc));
    typeInto(editor, "!");
    // A move, as a keyed reorder does it in browsers: disconnected and connected in one task.
    editor.remove();
    document.body.prepend(editor);
    await Promise.resolve();
    expect(editor.view).toBe(view);
    expect(subscriptionsMade()).toBe(2);
    expect(docs).toHaveLength(0);
  });

  it("reports the old controller's pending document after a controller swap, so a listener can set the controller again", () => {
    const { editor } = editorWith();
    const next = countedController("next");
    const last = countedController("last");
    editor.addEventListener("molat-doc-change", () => {
      editor.controller = last.controller;
    });
    typeInto(editor, "a");
    editor.controller = next.controller;
    expect(editor.controller).toBe(last.controller);
    expect(editor.textContent).toBe("last");
    expect(next.activeSubscriptions()).toBe(0);
    expect(last.activeSubscriptions()).toBe(2);
  });

  it("reports the old controller's document when a molat-change listener swaps the controller", () => {
    vi.useFakeTimers();
    const { editor } = editorWith();
    const next = countedController("next");
    const docs: Doc[] = [];
    editor.addEventListener("molat-doc-change", (event) => docs.push(event.detail.doc));
    editor.addEventListener("molat-change", () => {
      if (editor.controller !== next.controller) editor.controller = next.controller;
    });
    typeInto(editor, "a");
    vi.advanceTimersByTime(1000);
    expect(docs.map(docText)).toEqual(["a"]);
  });

  it("remounts its view when it moves to another document", async () => {
    const { editor, controller } = editorWith("hi");
    const view = editor.view!;
    const other = document.implementation.createHTMLDocument("pop-out");
    other.body.append(editor);
    await Promise.resolve();
    expect(editor.view).not.toBe(view);
    expect(editor.view?.dom.ownerDocument).toBe(other);
    expect(editor.textContent).toBe("hi");
    typeInto(editor, "!");
    expect(docText(controller.doc)).toBe("hi!");
  });

  it("puts its aria labels on the text box, and keeps them in step", () => {
    const editor = document.createElement("molat-editor");
    editor.setAttribute("aria-label", "Notes");
    editor.controller = countedController().controller;
    document.body.append(editor);
    const surface = editor.view!.dom;
    expect(surface.getAttribute("aria-label")).toBe("Notes");
    editor.setAttribute("aria-label", "Draft");
    expect(surface.getAttribute("aria-label")).toBe("Draft");
    editor.removeAttribute("aria-label");
    expect(surface.getAttribute("aria-label")).toBe("Editor");
  });

  it("reads viewOptions when the view mounts", () => {
    const editor = document.createElement("molat-editor");
    editor.viewOptions = { input: "contenteditable", inputRules: [] };
    editor.controller = countedController().controller;
    document.body.append(editor);
    expect(editor.view?.inputMode).toBe("contenteditable");
  });
});
