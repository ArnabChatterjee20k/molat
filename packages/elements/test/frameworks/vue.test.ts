// @vitest-environment happy-dom
// The bare <molat-editor> in Vue 3, through the single-file component docs/frameworks.md shows.
import "../dom.ts";
import { createApp, createSSRApp, h, nextTick, ref, type App } from "vue";
import { renderToString } from "vue/server-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Doc, EditorChange } from "@molat/engine";
import type { MolatEditor } from "../../src/index.ts";
import { countedController, docText, eventually, typeInto, watchEditorListeners } from "../../../../test-support/typing.ts";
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

describe("<molat-editor> in Vue 3", () => {
  it("gets its controller as a property, and typing 1,000 characters re-renders nothing", async () => {
    const { controller, subscriptionsMade } = countedController();
    const changes: EditorChange[] = [];
    let hostRenders = 0;
    mount(
      createApp({
        render() {
          hostRenders++;
          return h(Editor, { controller, onChange: (change: EditorChange) => changes.push(change) });
        },
      }),
    );
    const editor = editors()[0]!;
    expect(editor.controller).toBe(controller);
    expect(editor.hasAttribute("controller")).toBe(false);
    const rendersAfterMount = hostRenders;

    typeInto(editor, "x".repeat(1000));
    await nextTick();

    expect(docText(controller.doc)).toHaveLength(1000);
    expect(changes).toHaveLength(1000);
    expect(hostRenders - rendersAfterMount).toBe(0);
    expect(subscriptionsMade()).toBe(2);
  });

  it("mount, unmount and remount leaves exactly one editor and no leaked listeners", async () => {
    const listeners = watchEditorListeners();
    try {
      const { controller, activeSubscriptions } = countedController("hi");
      const first = mount(createApp(() => h(Editor, { controller })));
      const firstEditor = editors()[0]!;
      expect(listeners.on(firstEditor)).toBe(2);
      first.unmount();
      apps.splice(apps.indexOf(first), 1);
      await Promise.resolve();
      expect(activeSubscriptions()).toBe(0);
      expect(editors()).toHaveLength(0);

      mount(createApp(() => h(Editor, { controller })));
      expect(editors()).toHaveLength(1);
      expect(listeners.on(editors()[0]!)).toBe(2);
      expect(activeSubscriptions()).toBe(2);
    } finally {
      listeners.restore();
    }
  });

  it("calls the parent's latest listeners, including the debounced doc-change", async () => {
    const { controller } = countedController();
    const label = ref("first");
    const seen: string[] = [];
    const docs: [string, Doc][] = [];
    mount(
      createApp(() =>
        h(Editor, {
          controller,
          docChangeDelay: 20,
          onChange: ((value) => () => seen.push(value))(label.value),
          onDocChange: ((value) => (doc: Doc) => docs.push([value, doc]))(label.value),
        }),
      ),
    );
    const editor = editors()[0]!;
    expect(editor.docChangeDelay).toBe(20); // the delay reached the element
    typeInto(editor, "a");
    label.value = "second";
    await nextTick();
    typeInto(editor, "b");
    expect(seen).toEqual(["first", "second"]);
    await eventually(() => expect(docs).toHaveLength(1));
    expect(docs[0]![0]).toBe("second");
    expect(docText(docs[0]![1])).toBe("ab");
  });

  it("hydrates server HTML without a mismatch, and sets the controller and listeners", async () => {
    const { controller } = countedController("hi");
    const changes: EditorChange[] = [];
    const app = () => createSSRApp(() => h(Editor, { controller, onChange: (change: EditorChange) => changes.push(change) }));
    const html = await renderToString(app());
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mount(app(), html);
      const editor = editors()[0]!;
      expect(editor.controller).toBe(controller);
      typeInto(editor, "!");
      expect(changes).toHaveLength(1);
      expect(warnings).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      warnings.mockRestore();
      errors.mockRestore();
    }
  });
});
