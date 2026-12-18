// @vitest-environment happy-dom
// <molat-editor> with no controller: its own editor, from `doc`, `value` or nothing at all.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditor, createSchema, defaultSchemaSpec, type Doc, type Editor, type EditorChange } from "@molat/engine";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { countedController, docText, typeInto } from "../../../test-support/typing.ts";
import { MAX_VALUE_LENGTH, REMEMBERED_REPORTS, type MolatEditor } from "../src/editor.ts";
import * as published from "../src/index.ts";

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

const listItemSchema = () =>
  createSchema({
    ...defaultSchemaSpec,
    topLevel: [...defaultSchemaSpec.topLevel, "list_item"],
  });

/** A read-through proxy over every object in `value`, like a framework's reactive state. */
function deepProxy<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  return new Proxy(value as object, { get: (target, key) => deepProxy(Reflect.get(target, key)) }) as T;
}

describe("the package's exports", () => {
  it("name the limits docs/frameworks.md refers to", () => {
    expect(published.REMEMBERED_REPORTS).toBe(REMEMBERED_REPORTS);
    expect(published.MAX_VALUE_LENGTH).toBe(MAX_VALUE_LENGTH);
  });
});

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

  it("ignores an older report that comes back after a newer one, as a slow save does", () => {
    vi.useFakeTimers();
    const element = editor((element) => {
      element.doc = paragraphs("");
      element.docChangeDelay = 10;
    });
    const reports: Doc[] = [];
    element.addEventListener("molat-doc-change", (event) => reports.push(event.detail.doc));
    const controller = element.controller;
    typeInto(element, "a");
    vi.advanceTimersByTime(10);
    typeInto(element, "b");
    vi.advanceTimersByTime(10);
    typeInto(element, "c"); // not reported yet
    expect(reports.map(docText)).toEqual(["a", "ab"]);
    element.doc = JSON.parse(JSON.stringify(reports[0])) as Doc; // the first save's response, after the second
    element.value = JSON.stringify(reports[0], null, 2);
    expect(element.controller).toBe(controller);
    expect(shown(element)).toBe("abc");
    vi.advanceTimersByTime(10);
    expect(reports.map(docText)).toEqual(["a", "ab", "abc"]);
  });

  it(`remembers only its last ${REMEMBERED_REPORTS} reports: an older one loads`, () => {
    vi.useFakeTimers();
    const element = editor((element) => {
      element.doc = paragraphs("");
      element.docChangeDelay = 0;
    });
    const reports: Doc[] = [];
    element.addEventListener("molat-doc-change", (event) => reports.push(event.detail.doc));
    for (let i = 0; i <= REMEMBERED_REPORTS; i++) {
      typeInto(element, "x");
      vi.advanceTimersByTime(0);
    }
    expect(reports).toHaveLength(REMEMBERED_REPORTS + 1);
    element.doc = JSON.parse(JSON.stringify(reports[1])) as Doc; // the oldest one remembered
    expect(shown(element)).toBe("x".repeat(REMEMBERED_REPORTS + 1));
    element.doc = JSON.parse(JSON.stringify(reports[0])) as Doc; // forgotten
    expect(shown(element)).toBe("x");
  });

  it("loads an older report again once the host has loaded another document since", () => {
    vi.useFakeTimers();
    const element = editor((element) => {
      element.doc = paragraphs("");
      element.docChangeDelay = 0;
    });
    const reports: Doc[] = [];
    element.addEventListener("molat-doc-change", (event) => reports.push(event.detail.doc));
    typeInto(element, "a");
    vi.advanceTimersByTime(0);
    element.doc = paragraphs("other"); // another note
    element.doc = JSON.parse(JSON.stringify(reports[0])) as Doc; // back to the first note
    expect(shown(element)).toBe("a");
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
    element.doc = { blocks: [{ id: "p1", type: "paragraph" }] } as unknown as Doc;
    element.setAttribute("value", "[]");
    expect(errors).toEqual(["invalid_value", "too_large", "schema_violation", "invalid_value"]);
    expect(shown(element)).toBe("kept");
  });

  it("fails a deeply nested value with its own error, within the time budget", () => {
    const element = editor();
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    const depth = 50_000; // about 2.1M characters, under MAX_VALUE_LENGTH
    const deep = `{"blocks":[${'{"id":"q","type":"blockquote","children":['.repeat(depth)}${"]}".repeat(depth)}]}`;
    element.value = deep; // warm-up
    // A different value each run, so none is skipped as unchanged.
    const variants = ["r0", "r1", "r2"].map((id) => deep.replace('"q"', `"${id}"`));
    let run = 0;
    const { ms } = timeFastest(() => {
      element.value = variants[run++]!;
    });
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(errors).toEqual(["too_deep", "too_deep", "too_deep", "too_deep"]); // the warm-up plus three timed runs
  });

  it("loads a value attribute again with a schema set after it, while the document is unedited", () => {
    const schema = createSchema({
      ...defaultSchemaSpec,
      topLevel: [...defaultSchemaSpec.topLevel, "list_item"],
    });
    const listItem: Doc = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "note" }] }] }] };
    document.body.innerHTML = `<molat-editor value='${JSON.stringify(listItem)}'></molat-editor><molat-editor value='${JSON.stringify(paragraphs("plain"))}'></molat-editor>`;
    const [failed, loaded] = document.querySelectorAll("molat-editor");
    expect(failed!.controller).toBeNull(); // the default schema has no top-level list_item
    failed!.schema = schema;
    expect(shown(failed!)).toBe("note");
    loaded!.schema = schema;
    expect((loaded!.controller as Editor).schema).toBe(schema);
    expect(shown(loaded!)).toBe("plain");
    typeInto(loaded!, "!");
    loaded!.schema = createSchema(defaultSchemaSpec); // edited: the schema waits for the next document
    expect((loaded!.controller as Editor).schema).toBe(schema);
    expect(shown(loaded!)).toBe("!plain");
  });

  it("loads a document an explicit controller reported, once that controller is cleared", () => {
    vi.useFakeTimers();
    const element = editor((element) => {
      element.doc = paragraphs("own");
      element.docChangeDelay = 0;
    });
    element.controller = createEditor({ doc: paragraphs("") });
    let reported: Doc | undefined;
    element.addEventListener("molat-doc-change", (event) => (reported = event.detail.doc));
    typeInto(element, "theirs");
    vi.advanceTimersByTime(0);
    element.controller = null;
    element.doc = reported!;
    expect(shown(element)).toBe("theirs");
  });

  it("loads a value again after a doc replaced it", () => {
    const element = editor((element) => (element.value = JSON.stringify(paragraphs("A"))));
    element.doc = paragraphs("X");
    element.value = JSON.stringify(paragraphs("A"));
    expect(shown(element)).toBe("A");
  });

  it("keeps edits when the same doc object is set again, as a re-rendering host does", () => {
    const doc = paragraphs("hi");
    const element = editor((element) => (element.doc = doc));
    typeInto(element, "!!");
    element.doc = doc;
    expect(shown(element)).toBe("!!hi");
  });

  it("reports a doc that throws when read with molat-error, instead of throwing", () => {
    const element = editor((element) => (element.doc = paragraphs("kept")));
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    const hostile = new Proxy({}, { ownKeys: () => { throw new Error("boom"); } }) as Doc;
    expect(() => (element.doc = hostile)).not.toThrow();
    expect(errors).toEqual(["invalid_value"]);
    expect(shown(element)).toBe("kept");
  });

  it("parses and loads a flat value near MAX_VALUE_LENGTH within the time budget (outside the page: no view)", () => {
    const block = (i: number) => `{"id":"b${i}","type":"paragraph","content":[{"text":"x"}]}`;
    const count = Math.floor(MAX_VALUE_LENGTH / (block(999_999).length + 1)) - 1;
    const value = (first: string) => `{"blocks":[${Array.from({ length: count }, (_, i) => block(i)).join(",")}]}`.replace('"x"', `"${first}"`);
    const element = document.createElement("molat-editor");
    document.body.append(element); // it loads documents once it has joined a page...
    element.remove(); // ...and outside the page it loads without a view
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    element.value = value("warm-up");
    // This process's CPU time, not wall-clock time: on a busy machine (a CI runner, other test
    // workers) the wall clock counts time other processes ran, which pushed a ~300 ms load past
    // 500 ms. Three loads, each of a new value; the fastest counts, so a garbage collection in one
    // doesn't decide the result.
    const values = ["timed 1", "timed 2", "timed 3"].map(value);
    const ms = Math.min(
      ...values.map((next) => {
        const start = process.cpuUsage();
        element.value = next;
        const spent = process.cpuUsage(start);
        return (spent.user + spent.system) / 1000;
      }),
    );
    expect(ms).toBeLessThan(timeBudgetMs());
    const next = values.at(-1)!;
    expect(next.length).toBeGreaterThan(MAX_VALUE_LENGTH * 0.9);
    expect(next.length).toBeLessThanOrEqual(MAX_VALUE_LENGTH);
    expect(errors).toEqual([]);
    expect(element.doc!.blocks).toHaveLength(count);
  });

  it("resets to the first doc object when the host passes it again after reports", () => {
    vi.useFakeTimers();
    const initial = paragraphs("start");
    const element = editor((element) => {
      element.doc = initial;
      element.docChangeDelay = 0;
    });
    element.addEventListener("molat-doc-change", (event) => (element.doc = event.detail.doc)); // setDoc
    typeInto(element, "X");
    vi.advanceTimersByTime(0);
    element.doc = initial; // a reset button: setDoc(initial)
    expect(shown(element)).toBe("start");
  });

  it("loads doc or value set before it joins the page with the schema, in whatever order they were set", () => {
    const schema = createSchema({
      ...defaultSchemaSpec,
      topLevel: [...defaultSchemaSpec.topLevel, "list_item"],
    });
    const listItem: Doc = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "note" }] }] }] };
    const errors: string[] = [];
    const element = editor((element) => {
      element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
      element.doc = listItem; // React 19 sets props in JSX order
      element.schema = schema;
    });
    expect(errors).toEqual([]);
    expect(shown(element)).toBe("note");
  });

  it("loads whichever of a value attribute and a doc came last before it joined the page", () => {
    const element = document.createElement("molat-editor");
    element.setAttribute("value", JSON.stringify(paragraphs("attribute")));
    element.doc = paragraphs("property");
    document.body.append(element);
    expect(shown(element)).toBe("property");
  });

  it("fails a value or doc that isn't a document object instead of showing an empty one", () => {
    const element = editor((element) => (element.doc = paragraphs("kept")));
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    for (const value of ["null", "0", "false", '""', "[]"]) element.value = value;
    for (const doc of ["", 0, false]) element.doc = doc as unknown as Doc;
    expect(errors).toHaveLength(8);
    expect(shown(element)).toBe("kept");
  });

  it("doesn't bring back a document that failed to load once the user has edited, when the schema changes", () => {
    const element = editor((element) => (element.doc = paragraphs("A")));
    element.doc = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "B" }] }] }] } as Doc; // fails: no top-level list_item
    typeInto(element, "!");
    element.schema = createSchema({
      ...defaultSchemaSpec,
      topLevel: [...defaultSchemaSpec.topLevel, "list_item"],
    });
    expect(shown(element)).toBe("!A");
  });

  it("loads a new doc set just before the schema it needs, even after the user edited", () => {
    const element = editor((element) => (element.doc = paragraphs("old")));
    typeInto(element, "!");
    const next = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "next" }] }] }] } as Doc;
    element.doc = next; // doc={next} schema={nextSchema}, in template order
    element.schema = listItemSchema();
    expect(shown(element)).toBe("next");
  });

  it("reports a doc that throws null when read with molat-error", () => {
    const element = editor();
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    const hostile = {
      get blocks() {
        throw null;
      },
    } as unknown as Doc;
    expect(() => (element.doc = hostile)).not.toThrow();
    expect(errors).toEqual(["invalid_value"]);
  });

  it("moves an unedited document to a new schema even when the failed one still doesn't fit it", () => {
    const element = editor((element) => (element.doc = paragraphs("D1")));
    element.doc = { blocks: [{ id: "x", type: "paragraph" }] } as unknown as Doc;
    const schema = listItemSchema();
    element.schema = schema;
    expect(shown(element)).toBe("D1");
    expect((element.controller as Editor).schema).toBe(schema);
  });

  it("keeps edits when the doc or value a schema change loaded is set again", () => {
    const next = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "next" }] }] }] } as Doc;
    const byDoc = editor((element) => (element.doc = paragraphs("old")));
    byDoc.doc = next; // fails until the schema arrives
    byDoc.schema = listItemSchema();
    typeInto(byDoc, "!");
    byDoc.doc = next; // a host re-setting the same object
    expect(shown(byDoc)).toBe("!next");

    const byValue = editor((element) => (element.value = JSON.stringify(paragraphs("old"))));
    byValue.setAttribute("value", JSON.stringify(next));
    byValue.schema = listItemSchema();
    typeInto(byValue, "!");
    byValue.setAttribute("value", JSON.stringify(next));
    expect(shown(byValue)).toBe("!next");
  });

  it("keeps edits when a copy it took as an echo is set again", () => {
    const doc = paragraphs("hi");
    const element = editor((element) => (element.doc = doc));
    const copy = JSON.parse(JSON.stringify(doc)) as Doc;
    element.doc = copy;
    typeInto(element, "!");
    element.doc = copy;
    expect(shown(element)).toBe("!hi");
  });

  it("reports a schema that rejects the shown, unedited document once", () => {
    const element = editor((element) => (element.schema = listItemSchema()));
    element.doc = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "note" }] }] }] } as Doc;
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    element.schema = createSchema(defaultSchemaSpec);
    expect(errors).toEqual(["schema_violation"]);
    expect(shown(element)).toBe("note");
  });

  it("reports a doc whose error can't be read with molat-error, instead of throwing", () => {
    const element = editor();
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    const hostile = {
      get blocks() {
        throw {
          get code() {
            throw new Error("inner");
          },
        };
      },
    } as unknown as Doc;
    expect(() => (element.doc = hostile)).not.toThrow();
    expect(errors).toEqual(["invalid_value"]);
  });

  it("loads the doc the host asked for last once a schema fits it, after a schema that fit neither", () => {
    const withTopLevel = (...types: string[]) =>
      createSchema({
        ...defaultSchemaSpec,
        topLevel: [...defaultSchemaSpec.topLevel, ...types],
      });
    const element = editor((element) => (element.schema = withTopLevel("list_item")));
    element.doc = { blocks: [{ id: "a", type: "list_item", children: [{ id: "ap", type: "paragraph", content: [{ text: "A" }] }] }] } as Doc;
    element.doc = { blocks: [{ id: "b", type: "task_item", children: [{ id: "bp", type: "paragraph", content: [{ text: "B" }] }] }] } as Doc; // fails
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    element.schema = withTopLevel(); // fits neither: one error, for B
    expect(errors).toEqual(["schema_violation"]);
    element.schema = withTopLevel("list_item", "task_item");
    expect(shown(element)).toBe("B");
  });

  it("keeps a doc a molat-error listener loads during a schema change", () => {
    const element = editor((element) => (element.doc = paragraphs("D1")));
    element.doc = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "C" }] }] }] } as Doc; // fails
    element.addEventListener("molat-error", () => (element.doc = paragraphs("fallback")));
    element.schema = createSchema({ ...defaultSchemaSpec }); // still no top-level list_item
    expect(shown(element)).toBe("fallback");
  });

  it("forgets a failed doc once the host sets the shown one back, so a later schema doesn't bring it back", () => {
    const listItem = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "C" }] }] }] } as Doc;
    const original = paragraphs("A");
    const byDoc = editor((element) => (element.doc = original));
    byDoc.doc = listItem; // fails
    byDoc.doc = JSON.parse(JSON.stringify(original)) as Doc; // the host reverts its state
    byDoc.schema = listItemSchema();
    expect(shown(byDoc)).toBe("A");

    const json = JSON.stringify(original);
    const byValue = editor((element) => (element.value = json));
    byValue.value = JSON.stringify(listItem); // fails
    byValue.value = JSON.stringify(byValue.doc); // the shown document, as JSON
    byValue.schema = listItemSchema();
    expect(shown(byValue)).toBe("A");
  });

  it("keeps a doc a molat-error listener loads by changing the schema", () => {
    const element = editor((element) => (element.doc = paragraphs("D1")));
    element.doc = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "C" }] }] }] } as Doc; // fails
    let isWidened = false;
    element.addEventListener("molat-error", () => {
      if (isWidened) return;
      isWidened = true;
      element.schema = listItemSchema();
    });
    element.schema = createSchema({ ...defaultSchemaSpec }); // still no top-level list_item: the listener widens it
    expect(shown(element)).toBe("C");
  });

  it("doesn't loop when a molat-error listener sets the failing doc again", () => {
    const element = editor((element) => (element.doc = paragraphs("kept")));
    const failing = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "C" }] }] }] } as Doc;
    let errors = 0;
    element.addEventListener("molat-error", () => {
      errors++;
      element.doc = failing;
    });
    element.doc = failing;
    expect(errors).toBe(1);
    expect(shown(element)).toBe("kept");
  });

  it("doesn't retry a failed doc or value set again: only a new schema retries it", () => {
    const element = editor((element) => (element.doc = paragraphs("kept")));
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    const failing = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "C" }] }] }] } as Doc;
    element.doc = failing;
    element.doc = failing; // a host re-rendering
    element.value = JSON.stringify(failing);
    element.value = JSON.stringify(failing); // Vue sets value on every render
    expect(errors).toEqual(["schema_violation", "schema_violation"]);
    element.schema = listItemSchema();
    expect(shown(element)).toBe("C");
  });

  it("still ignores a failed doc set again after a schema change that fit nothing", () => {
    const element = editor((element) => (element.doc = paragraphs("D1")));
    const errors: string[] = [];
    element.addEventListener("molat-error", (event) => errors.push(event.detail.code));
    const failing = { blocks: [{ id: "c1", type: "list_item", children: [{ id: "c1p", type: "paragraph", content: [{ text: "C" }] }] }] } as Doc;
    element.doc = failing;
    element.schema = createSchema({ ...defaultSchemaSpec }); // still no top-level list_item: the shown doc reloads quietly
    element.doc = failing; // a ref callback re-running
    element.doc = failing;
    expect(errors).toEqual(["schema_violation", "schema_violation"]);
    expect(shown(element)).toBe("D1");
  });

  it("keeps unreported edits when the host restores the shown doc after a failed one", () => {
    const a = paragraphs("a");
    const element = editor((element) => (element.doc = a));
    typeInto(element, "bc"); // not reported yet
    element.doc = { blocks: [{ id: "x", type: "paragraph" }] } as unknown as Doc; // fails
    element.doc = a; // the host's error handler restores its previous state
    expect(shown(element)).toBe("bca");
  });

  it("ignores its report coming back as JSON with other key order or spacing", () => {
    vi.useFakeTimers();
    const element = editor((element) => {
      element.value = JSON.stringify(paragraphs(""));
      element.docChangeDelay = 0;
    });
    let reported: Doc | undefined;
    element.addEventListener("molat-doc-change", (event) => (reported = event.detail.doc));
    typeInto(element, "ab");
    vi.advanceTimersByTime(0);
    const controller = element.controller;
    const reordered = (value: unknown): unknown =>
      Array.isArray(value) ? value.map(reordered) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reordered(v)])) : value;
    element.value = JSON.stringify(reordered(reported), null, 2); // saved as jsonb, read back
    expect(element.controller).toBe(controller);
    expect(shown(element)).toBe("ab");
  });

  it("treats its own controller set back as `controller` as no explicit controller", () => {
    const element = editor((element) => (element.doc = paragraphs("one")));
    element.controller = element.controller; // a host sharing editor.controller with every molat-* element
    element.doc = paragraphs("two");
    expect(shown(element)).toBe("two");
    expect(docText(element.controller!.doc)).toBe("two");
  });

  it("forwards focus to its view, so the toolbar and menus can return focus to the text", () => {
    const element = editor((element) => (element.doc = paragraphs("hi")));
    element.controller!.focus();
    expect(document.activeElement).toBe(element.view!.dom);
  });
});
