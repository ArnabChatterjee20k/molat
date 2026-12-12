// @vitest-environment happy-dom
// <molat-editor> with no controller: its own editor, from `doc`, `value` or nothing at all.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Doc, EditorChange } from "@molat/engine";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { countedController, docText, typeInto } from "../../../test-support/typing.ts";
import { MAX_VALUE_LENGTH, type MolatEditor } from "../src/editor.ts";

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

const paragraphs = (...lines: string[]): Doc => ({
  blocks: lines.map((text, i) => ({ id: `p${i + 1}`, type: "paragraph", content: text ? [{ text }] : [] })),
});

function editor(setup: (element: MolatEditor) => void = () => {}): MolatEditor {
  const element = document.createElement("molat-editor");
  setup(element);
  document.body.append(element);
  return element;
}

const shown = (element: MolatEditor) => element.view?.dom.textContent ?? null;

/** A read-through proxy over every object in `value`, like a framework's reactive state. */
function deepProxy<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  return new Proxy(value as object, { get: (target, key) => deepProxy(Reflect.get(target, key)) }) as T;
}

describe("<molat-editor> with no controller", () => {
  it("stays empty with nothing to show, so a server-rendered tag has no children before a framework hydrates it", () => {
    const element = editor();
    expect(element.controller).toBeNull();
    expect(element.doc).toBeNull();
    expect(element.childNodes).toHaveLength(0);
  });

  it("works with zero setup from an empty value: an empty document, typing, events and undo", () => {
    document.body.innerHTML = `<molat-editor value=""></molat-editor>`;
    const element = document.querySelector("molat-editor")!;
    const changes: EditorChange[] = [];
    element.addEventListener("molat-change", (event) => changes.push(event.detail));
    expect(element.controller).not.toBeNull();
    typeInto(element, "abc");
    expect(docText(element.controller!.doc)).toBe("abc");
    expect(changes.filter((change) => change.docChanged)).toHaveLength(3);
    element.controller!.run("undo");
    expect(docText(element.controller!.doc)).toBe("");
  });

  it("shows `doc`, set before or after it joins the page; a new doc starts a new history", () => {
    const element = editor((element) => (element.doc = paragraphs("hello")));
    expect(shown(element)).toBe("hello");
    typeInto(element, "> ");
    element.doc = paragraphs("bye");
    expect(shown(element)).toBe("bye");
    expect(element.controller!.can("undo")).toBe(false);
  });

  it("loads `value` (Molat JSON) from the attribute, as server-rendered HTML does, and from the property", () => {
    document.body.innerHTML = `<molat-editor value='${JSON.stringify(paragraphs("from the server"))}'></molat-editor>`;
    const element = document.querySelector("molat-editor")!;
    expect(shown(element)).toBe("from the server");
    element.value = JSON.stringify(paragraphs("from a property"));
    expect(shown(element)).toBe("from a property");
    expect(JSON.parse(element.value)).toEqual(element.controller!.doc);
  });

  it("gives an explicit controller precedence, and falls back to its own editor when it's cleared", () => {
    const { controller } = countedController("explicit");
    const element = editor((element) => {
      element.doc = paragraphs("own");
      element.controller = controller;
    });
    expect(shown(element)).toBe("explicit");
    expect(element.controller).toBe(controller);
    element.doc = paragraphs("own, later"); // kept for later; the explicit controller stays on screen
    expect(shown(element)).toBe("explicit");
    element.controller = null;
    expect(shown(element)).toBe("own, later");
    expect(element.controller).not.toBe(controller);
  });

  it("ignores its own reported document coming back, so a controlled doc doesn't loop or move the caret", () => {
    vi.useFakeTimers();
    const element = editor((element) => {
      element.doc = paragraphs("");
      element.docChangeDelay = 10;
    });
    let reported: Doc | undefined;
    element.addEventListener("molat-doc-change", (event) => {
      reported = event.detail.doc;
      element.doc = event.detail.doc; // what a framework does with onDocChange={setDoc}
    });
    typeInto(element, "ab");
    vi.advanceTimersByTime(10);
    expect(reported).toBeDefined();
    const controller = element.controller;
    typeInto(element, "c");
    element.doc = reported!; // a late echo of an older report
    expect(element.controller).toBe(controller);
    expect(shown(element)).toBe("abc");
  });

  it("ignores its own reported document coming back as a JSON value, too", () => {
    vi.useFakeTimers();
    const element = editor((element) => {
      element.value = JSON.stringify(paragraphs(""));
      element.docChangeDelay = 10;
    });
    let reported = "";
    element.addEventListener("molat-doc-change", (event) => (reported = JSON.stringify(event.detail.doc)));
    typeInto(element, "ab");
    vi.advanceTimersByTime(10);
    const controller = element.controller;
    typeInto(element, "c");
    element.value = reported; // a host binding value={JSON.stringify(doc)} catching up late
    expect(element.controller).toBe(controller);
    expect(shown(element)).toBe("abc");
  });

  it("ignores a copy of its reported document, as Vue's ref() and Svelte's $state hand back", () => {
    vi.useFakeTimers();
    const element = editor((element) => {
      element.doc = paragraphs("");
      element.docChangeDelay = 10;
    });
    const copies: Doc[] = [];
    element.addEventListener("molat-doc-change", (event) => {
      const copy = deepProxy(event.detail.doc);
      copies.push(copy);
      element.doc = copy;
    });
    const controller = element.controller;
    typeInto(element, "ab");
    vi.advanceTimersByTime(10);
    expect(copies).toHaveLength(1);
    typeInto(element, "c");
    element.doc = JSON.parse(JSON.stringify(copies[0])) as Doc; // a late echo of an older report, copied
    expect(element.controller).toBe(controller);
    expect(shown(element)).toBe("abc");
    element.doc = paragraphs("abd"); // different content still replaces it
    expect(shown(element)).toBe("abd");
  });

  it("drops an unreported change when the host replaces the document", () => {
    vi.useFakeTimers();
    const element = editor((element) => (element.doc = paragraphs("")));
    const reports: string[] = [];
    element.addEventListener("molat-doc-change", (event) => reports.push(docText(event.detail.doc)));
    typeInto(element, "draft");
    element.doc = paragraphs("replaced");
    vi.advanceTimersByTime(1000);
    expect(reports).toEqual([]);
  });

  it("reports a document it can't load with molat-error, and keeps what it shows", () => {
    const element = editor((element) => (element.doc = paragraphs("kept")));
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    element.value = "{not json";
    element.value = "x".repeat(MAX_VALUE_LENGTH + 1);
    element.doc = { blocks: [{ id: "p1", type: "no-such-block" }] } as unknown as Doc;
    element.setAttribute("value", "[]");
    expect(errors).toEqual(["invalid_value", "too_large", "schema_violation", "schema_violation"]);
    expect(shown(element)).toBe("kept");
  });

  it("fails a deeply nested value with its own error, within the time budget", () => {
    const element = editor();
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    const depth = 100_000;
    const deep = `{"blocks":[${'{"id":"q","type":"blockquote","children":['.repeat(depth)}${"]}".repeat(depth)}]}`;
    element.value = deep; // warm-up
    const start = performance.now();
    element.value = deep.replace('"q"', '"r"');
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
    expect(errors).toHaveLength(2);
    expect(errors.every((code) => code === "too_deep" || code === "invalid_value")).toBe(true);
  });

  it("forwards focus to its view, so the toolbar and menus can return focus to the text", () => {
    const element = editor((element) => (element.doc = paragraphs("hi")));
    element.controller!.focus();
    expect(document.activeElement).toBe(element.view!.dom);
  });
});
