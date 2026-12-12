// @vitest-environment happy-dom
import "../../elements/test/dom.ts";
import { createApp, defineComponent, h, nextTick, ref, shallowRef, type App } from "vue";
import { afterEach, describe, expect, it } from "vitest";
import type { Doc, EditorChange, EditorController } from "@molat/engine";
import type { MolatSlashMenu as SlashMenuElement, MolatToolbar as ToolbarElement } from "@molat/elements";
import { countedController, docText, eventually, typeInto, watchEditorListeners } from "../../../test-support/typing.ts";
import { MolatEditor, MolatSlashMenu, MolatToolbar, type MolatEditorHandle } from "../src/index.ts";

const apps: App[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  document.body.replaceChildren();
});

function render(component: Parameters<typeof createApp>[0]): App {
  const app = createApp(component);
  apps.push(app);
  app.mount(document.body.appendChild(document.createElement("div")));
  return app;
}

function editors(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("molat-editor")];
}

async function mounted(): Promise<HTMLElement> {
  await eventually(() => expect(document.querySelectorAll(".molat-editor-surface")).toHaveLength(1));
  return editors()[0]!;
}

describe("MolatEditor (Vue)", () => {
  it("typing 1,000 characters renders the host zero times and creates the editor once", async () => {
    const { controller, subscriptionsMade, activeSubscriptions } = countedController();
    let hostRenders = 0;
    const changes: EditorChange[] = [];
    render(
      defineComponent(() => {
        const label = ref("Notes");
        return () => {
          hostRenders++;
          return h(MolatEditor, { controller, "aria-label": label.value, onChange: (change: EditorChange) => changes.push(change) });
        };
      }),
    );
    const editor = await mounted();
    const rendersAfterMount = hostRenders;

    typeInto(editor, "x".repeat(1000));
    await nextTick();

    expect(docText(controller.doc)).toHaveLength(1000);
    expect(changes).toHaveLength(1000);
    expect(hostRenders - rendersAfterMount).toBe(0);
    expect(subscriptionsMade()).toBe(2);
    expect(activeSubscriptions()).toBe(2);
    expect(editor.getAttribute("aria-label")).toBe("Notes");
  });

  it("mount, unmount and remount leaves exactly one editor and no leaked listeners", async () => {
    const listeners = watchEditorListeners();
    try {
      const { controller, activeSubscriptions } = countedController("hi");
      const first = render(() => h(MolatEditor, { controller }));
      const firstEditor = await mounted();
      expect(listeners.on(firstEditor)).toBe(2);

      first.unmount();
      apps.splice(apps.indexOf(first), 1);
      expect(listeners.on(firstEditor)).toBe(0);
      expect(activeSubscriptions()).toBe(0);
      expect(editors()).toHaveLength(0);

      render(() => h(MolatEditor, { controller }));
      const secondEditor = await mounted();
      expect(editors()).toHaveLength(1);
      expect(listeners.on(secondEditor)).toBe(2);
      expect(activeSubscriptions()).toBe(2);
      expect(secondEditor.textContent).toBe("hi");
    } finally {
      listeners.restore();
    }
  });

  it("calls the latest change listener after the host re-renders", async () => {
    const { controller } = countedController();
    const seen: string[] = [];
    const label = ref("first");
    render(() => h(MolatEditor, { controller, onChange: ((value) => () => seen.push(value))(label.value) }));
    const editor = await mounted();
    typeInto(editor, "a");
    label.value = "second";
    await nextTick();
    typeInto(editor, "b");
    expect(seen).toEqual(["first", "second"]);
  });

  it("emits doc-change once typing has paused for docChangeDelay", async () => {
    const { controller } = countedController();
    const docs: Doc[] = [];
    render(() => h(MolatEditor, { controller, docChangeDelay: 20, onDocChange: (doc: Doc) => docs.push(doc) }));
    const editor = await mounted();
    typeInto(editor, "abc");
    expect(docs).toHaveLength(0);
    await eventually(() => expect(docs).toHaveLength(1));
    expect(docText(docs[0]!)).toBe("abc");
  });

  it("mounts a new view when the controller changes, and lets go of the old one", async () => {
    const one = countedController("one");
    const two = countedController("two");
    const controller = shallowRef<EditorController>(one.controller);
    render(() => h(MolatEditor, { controller: controller.value }));
    const editor = await mounted();
    controller.value = two.controller;
    await eventually(() => expect(editor.textContent).toBe("two"));
    expect(one.activeSubscriptions()).toBe(0);
    expect(two.activeSubscriptions()).toBe(2);
  });

  it("exposes the element and its view, and focuses the text box", async () => {
    const { controller } = countedController("hi");
    const handle = ref<MolatEditorHandle | null>(null);
    render(() => h(MolatEditor, { controller, id: "notes", class: "notes", ref: handle }));
    const editor = await mounted();
    expect(handle.value!.element).toBe(editor);
    expect(editor.id).toBe("notes");
    expect(editor.className).toBe("notes");
    handle.value!.focus();
    expect(document.activeElement).toBe(handle.value!.view?.dom);
  });

  it("passes backend to the element untouched", async () => {
    const { controller } = countedController();
    const backend = { kind: "local-only" };
    render(() => h(MolatEditor, { controller, backend }));
    const editor = (await mounted()) as HTMLElement & { backend?: unknown };
    expect(editor.backend).toBe(backend);
    expect(editor.hasAttribute("backend")).toBe(false);
  });

  it("hands the controller to the toolbar and points the slash menu at the editor by id", async () => {
    const { controller } = countedController();
    render(() => h("div", [h(MolatToolbar, { controller }), h(MolatEditor, { controller, id: "notes" }), h(MolatSlashMenu, { controller, surface: "notes" })]));
    const editor = await mounted();
    const toolbar = document.querySelector<ToolbarElement>("molat-toolbar")!;
    const slashMenu = document.querySelector<SlashMenuElement>("molat-slash-menu")!;
    await eventually(() => expect(toolbar.controller).toBe(controller));
    await eventually(() => expect(slashMenu.controller).toBe(controller));
    expect(slashMenu.surface).toBe(editor);
  });
});
