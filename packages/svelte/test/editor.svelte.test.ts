// @vitest-environment happy-dom
import "../../elements/test/dom.ts";
import { flushSync, mount, unmount, type Component } from "svelte";
import { afterEach, describe, expect, it } from "vitest";
import type { Doc, EditorChange, EditorController } from "@molat/engine";
import type { MolatSlashMenu as SlashMenuElement, MolatToolbar as ToolbarElement } from "@molat/elements";
import { countedController, docText, eventually, typeInto, watchEditorListeners } from "../../../test-support/typing.ts";
import { MolatEditor, MolatSlashMenu, MolatToolbar } from "../src/index.ts";

const mounted: Record<string, unknown>[] = [];
afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.replaceChildren();
});

function render<Props extends Record<string, any>, Exports extends Record<string, any>>(component: Component<Props, Exports>, props: Props): Exports {
  const instance = mount(component, { target: document.body.appendChild(document.createElement("div")), props });
  mounted.push(instance);
  return instance;
}

function editors(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("molat-editor")];
}

async function editorMounted(): Promise<HTMLElement> {
  await eventually(() => expect(document.querySelectorAll(".molat-editor-surface")).toHaveLength(1));
  return editors()[0]!;
}

describe("MolatEditor (Svelte)", () => {
  it("typing 1,000 characters leaves the host element alone and creates the editor once", async () => {
    const { controller, subscriptionsMade, activeSubscriptions } = countedController();
    const changes: EditorChange[] = [];
    render(MolatEditor, { controller, "aria-label": "Notes", onChange: (change: EditorChange) => changes.push(change) });
    const editor = await editorMounted();
    const hostUpdates: MutationRecord[] = [];
    const observer = new MutationObserver((records) => hostUpdates.push(...records));
    observer.observe(editor, { attributes: true });
    observer.observe(editor.parentElement!, { childList: true });

    typeInto(editor, "x".repeat(1000));
    flushSync();
    await Promise.resolve();
    observer.disconnect();

    expect(docText(controller.doc)).toHaveLength(1000);
    expect(changes).toHaveLength(1000);
    expect(hostUpdates).toHaveLength(0);
    expect(subscriptionsMade()).toBe(2);
    expect(activeSubscriptions()).toBe(2);
    expect(editor.getAttribute("aria-label")).toBe("Notes");
  });

  it("mount, unmount and remount leaves exactly one editor and no leaked listeners", async () => {
    const listeners = watchEditorListeners();
    try {
      const { controller, activeSubscriptions } = countedController("hi");
      const first = render(MolatEditor, { controller });
      const firstEditor = await editorMounted();
      expect(listeners.on(firstEditor)).toBe(2);

      unmount(first);
      mounted.splice(mounted.indexOf(first), 1);
      expect(listeners.on(firstEditor)).toBe(0);
      expect(activeSubscriptions()).toBe(0);
      expect(editors()).toHaveLength(0);

      render(MolatEditor, { controller });
      const secondEditor = await editorMounted();
      expect(editors()).toHaveLength(1);
      expect(listeners.on(secondEditor)).toBe(2);
      expect(activeSubscriptions()).toBe(2);
      expect(secondEditor.textContent).toBe("hi");
    } finally {
      listeners.restore();
    }
  });

  it("calls the latest onChange and onDocChange after the props change, without re-adding listeners", async () => {
    const listeners = watchEditorListeners();
    try {
      const { controller } = countedController();
      const seen: string[] = [];
      const docs: [string, Doc][] = [];
      const props = $state({
        controller,
        docChangeDelay: 20,
        onChange: () => seen.push("first"),
        onDocChange: (doc: Doc) => docs.push(["first", doc]),
      });
      render(MolatEditor, props);
      const editor = await editorMounted();
      typeInto(editor, "a");
      props.onChange = () => seen.push("second");
      props.onDocChange = (doc: Doc) => docs.push(["second", doc]);
      flushSync();
      typeInto(editor, "b");
      expect(seen).toEqual(["first", "second"]);
      await eventually(() => expect(docs).toHaveLength(1));
      expect(docs[0]![0]).toBe("second");
      expect(docText(docs[0]![1])).toBe("ab");
      expect(listeners.on(editor)).toBe(2);
    } finally {
      listeners.restore();
    }
  });

  it("mounts a new view when the controller changes, and lets go of the old one", async () => {
    const one = countedController("one");
    const two = countedController("two");
    const props = $state<{ controller: EditorController }>({ controller: one.controller });
    render(MolatEditor, props);
    const editor = await editorMounted();
    props.controller = two.controller;
    flushSync();
    await eventually(() => expect(editor.textContent).toBe("two"));
    expect(one.activeSubscriptions()).toBe(0);
    expect(two.activeSubscriptions()).toBe(2);
  });

  it("gives the element and its view through bind:this, and focuses the text box", async () => {
    const { controller } = countedController("hi");
    const instance = render(MolatEditor, { controller, id: "notes", class: "notes" });
    const editor = await editorMounted();
    expect(instance.getElement()).toBe(editor);
    expect(editor.id).toBe("notes");
    expect(editor.className).toBe("notes");
    instance.focus();
    expect(document.activeElement).toBe(instance.getView()?.dom);
  });

  it("passes backend to the element untouched", async () => {
    const { controller } = countedController();
    const backend = { kind: "local-only" };
    render(MolatEditor, { controller, backend });
    const editor = (await editorMounted()) as HTMLElement & { backend?: unknown };
    expect(editor.backend).toBe(backend);
    expect(editor.hasAttribute("backend")).toBe(false);
  });

  it("hands the controller to the toolbar and points the slash menu at the editor by id", async () => {
    const { controller } = countedController();
    render(MolatToolbar, { controller, "link-popover": "links" });
    // A fresh id: happy-dom's getElementById can still return an earlier test's removed element.
    render(MolatEditor, { controller, id: "typing-here" });
    render(MolatSlashMenu, { controller, surface: "typing-here" });
    const editor = await editorMounted();
    const toolbar = document.querySelector<ToolbarElement>("molat-toolbar")!;
    const slashMenu = document.querySelector<SlashMenuElement>("molat-slash-menu")!;
    await eventually(() => expect(toolbar.controller).toBe(controller));
    await eventually(() => expect(slashMenu.controller).toBe(controller));
    expect(toolbar.getAttribute("link-popover")).toBe("links");
    expect(slashMenu.surface).toBe(editor);
  });
});
