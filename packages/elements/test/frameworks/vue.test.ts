// @vitest-environment happy-dom
// The bare <molat-editor> in Vue 3, through the single-file component docs/frameworks.md shows.
import "../dom.ts";
import { createApp, createSSRApp, h, nextTick, ref, type App } from "vue";
import { renderToString } from "vue/server-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Doc } from "@molat/engine";
import type { MolatEditor } from "../../src/index.ts";
import { docText, eventually, typeInto, watchEditorListeners } from "../../../../test-support/typing.ts";
import Editor from "./fixtures/Editor.vue";

const apps: App[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  document.body.replaceChildren();
});

function mount(app: App, html = ""): App {
  apps.push(app);
  const container = document.body.appendChild(document.createElement("div"));
  container.innerHTML = html;
  app.mount(container);
  return app;
}

const editors = () => [...document.querySelectorAll<MolatEditor>("molat-editor")];
const paragraph = (text: string): Doc => ({ blocks: [{ id: "p1", type: "paragraph", content: text ? [{ text }] : [] }] });

describe("<molat-editor> in Vue 3", () => {
  it("gets doc as a property, and typing 1,000 characters re-renders nothing", async () => {
    let hostRenders = 0;
    const doc = paragraph("hi");
    mount(
      createApp({
        render() {
          hostRenders++;
          return h(Editor, { doc });
        },
      }),
    );
    const editor = editors()[0]!;
    expect(docText(editor.doc!)).toBe("hi");
    expect(editor.hasAttribute("doc")).toBe(false);
    let changes = 0;
    editor.addEventListener("molat-change", () => changes++);
    const rendersAfterMount = hostRenders;

    typeInto(editor, "x".repeat(1000));
    await nextTick();

    expect(docText(editor.doc!)).toHaveLength(1002);
    expect(changes).toBe(1000);
    expect(hostRenders - rendersAfterMount).toBe(0);
  });

  it("round-trips v-model:doc held in a ref() without replacing the editor or moving the caret", async () => {
    const doc = ref(paragraph("")); // hands the element back a reactive copy of what it reported
    const rendered: Doc[] = [];
    mount(
      createApp(() => {
        rendered.push(doc.value);
        return h(Editor, { doc: doc.value, "onUpdate:doc": (next: Doc) => (doc.value = next) });
      }),
    );
    const editor = editors()[0]!;
    editor.docChangeDelay = 10;
    const controller = editor.controller;
    typeInto(editor, "ab");
    await eventually(() => expect(rendered.map(docText)).toContain("ab")); // the parent re-rendered with the report
    typeInto(editor, "c");
    expect(editor.controller).toBe(controller);
    expect(docText(editor.doc!)).toBe("abc");
  });

  it("mount, unmount and remount leaves exactly one editor and no leaked listeners", async () => {
    const listeners = watchEditorListeners();
    try {
      const first = mount(createApp(() => h(Editor, { doc: paragraph("hi") })));
      const firstEditor = editors()[0]!;
      expect(listeners.on(firstEditor)).toBe(1);
      expect(firstEditor.querySelectorAll(".molat-editor-surface")).toHaveLength(1);
      first.unmount();
      apps.splice(apps.indexOf(first), 1);
      await Promise.resolve(); // the element lets go of its view a microtask after leaving the page
      expect(firstEditor.view).toBeNull();
      expect(editors()).toHaveLength(0);

      mount(createApp(() => h(Editor, { doc: paragraph("again") })));
      expect(editors()).toHaveLength(1);
      expect(listeners.on(editors()[0]!)).toBe(1);
      expect(editors()[0]!.querySelectorAll(".molat-editor-surface")).toHaveLength(1);
      expect(editors()[0]!.textContent).toBe("again");
    } finally {
      listeners.restore();
    }
  });

  it("calls the parent's latest update:doc listener after it re-renders", async () => {
    const label = ref("first");
    const reports: [string, Doc][] = [];
    const doc = paragraph("");
    mount(
      createApp(() =>
        h(Editor, { doc, "onUpdate:doc": ((value) => (next: Doc) => reports.push([value, next]))(label.value) }),
      ),
    );
    const editor = editors()[0]!;
    editor.docChangeDelay = 0;
    label.value = "second";
    await nextTick();
    typeInto(editor, "a");
    await eventually(() => expect(reports).toHaveLength(1));
    expect(reports[0]![0]).toBe("second");
    expect(docText(reports[0]![1])).toBe("a");
  });

  it("reports a bad value once, however often the parent re-renders and sets it again", async () => {
    const count = ref(0);
    const errors: string[] = [];
    mount(createApp(() => h("div", { "data-count": count.value }, [h("molat-editor", { value: '{"blocks":[{"id":"x","type":"paragraph"}]}', "onMolat-error": (event: CustomEvent<{ code: string }>) => errors.push(event.detail.code) })])));
    count.value++;
    await nextTick();
    count.value++;
    await nextTick();
    expect(errors).toEqual(["schema_violation"]);
  });

  it("hydrates server HTML without a mismatch, shows the document, and reports changes", async () => {
    const reports: Doc[] = [];
    const app = () => createSSRApp(() => h(Editor, { doc: paragraph("hi"), "onUpdate:doc": (doc: Doc) => reports.push(doc) }));
    const html = await renderToString(app());
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mount(app(), html);
      const editor = editors()[0]!;
      expect(editor.textContent).toBe("hi");
      editor.docChangeDelay = 0;
      typeInto(editor, "!");
      await eventually(() => expect(reports.map(docText)).toEqual(["!hi"]));
      expect(warnings).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      warnings.mockRestore();
      errors.mockRestore();
    }
  });
});
