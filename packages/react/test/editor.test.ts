// @vitest-environment happy-dom
import "../../elements/test/dom.ts";
import { createElement as h, Profiler, StrictMode, useState, type ReactNode } from "react";
import { act } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Doc, EditorChange, EditorController } from "@molat/engine";
import type { MolatSlashMenu as SlashMenuElement, MolatToolbar as ToolbarElement } from "@molat/elements";
import { countedController, docText, eventually, typeInto, watchEditorListeners } from "../../../test-support/typing.ts";
import { MolatEditor, MolatSlashMenu, MolatToolbar, type MolatEditorHandle, type MolatEditorProps } from "../src/index.ts";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const roots: Root[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren();
});

async function render(node: ReactNode): Promise<Root> {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(h(StrictMode, null, node)));
  return root;
}

function editors(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("molat-editor")];
}

/** Waits for the element to register and mount its view. */
async function mounted(): Promise<HTMLElement> {
  await eventually(() => expect(document.querySelectorAll(".molat-editor-surface")).toHaveLength(1));
  return editors()[0]!;
}

describe("MolatEditor (React)", () => {
  it("typing 1,000 characters renders the host zero times and creates the editor once", async () => {
    const { controller, subscriptionsMade, activeSubscriptions } = countedController();
    let hostRenders = 0;
    const changes: EditorChange[] = [];
    function Host() {
      hostRenders++;
      const [label] = useState("Notes");
      return h(MolatEditor, { controller, "aria-label": label, onChange: (change) => changes.push(change) });
    }
    let commits = 0; // React commits anywhere under the host, the adapter included
    await render(h(Profiler, { id: "host", onRender: () => void commits++ }, h(Host)));
    const editor = await mounted();
    const rendersAfterMount = hostRenders;
    const commitsAfterMount = commits;

    typeInto(editor, "x".repeat(1000));
    await act(async () => {});

    expect(docText(controller.doc)).toHaveLength(1000);
    expect(changes).toHaveLength(1000);
    expect(hostRenders - rendersAfterMount).toBe(0);
    expect(commits - commitsAfterMount).toBe(0);
    // One view and one element subscription, even though StrictMode ran every effect twice.
    expect(subscriptionsMade()).toBe(2);
    expect(activeSubscriptions()).toBe(2);
    expect(editors()).toHaveLength(1);
  });

  it("StrictMode mount, unmount and remount leaves exactly one editor and no leaked listeners", async () => {
    const listeners = watchEditorListeners();
    try {
      const { controller, activeSubscriptions } = countedController("hi");
      const first = await render(h(MolatEditor, { controller }));
      const firstEditor = await mounted();
      expect(listeners.on(firstEditor)).toBe(2); // molat-change and molat-doc-change, once each
      expect(activeSubscriptions()).toBe(2);

      await act(async () => first.unmount());
      roots.splice(roots.indexOf(first), 1);
      expect(listeners.on(firstEditor)).toBe(0);
      expect(activeSubscriptions()).toBe(0);
      expect(editors()).toHaveLength(0);

      await render(h(MolatEditor, { controller }));
      const secondEditor = await mounted();
      expect(editors()).toHaveLength(1);
      expect(secondEditor.querySelectorAll(".molat-editor-surface")).toHaveLength(1);
      expect(listeners.on(secondEditor)).toBe(2);
      expect(activeSubscriptions()).toBe(2);
      expect(secondEditor.textContent).toBe("hi");
    } finally {
      listeners.restore();
    }
  });

  it("calls the latest onChange after the host re-renders, without re-adding listeners", async () => {
    const listeners = watchEditorListeners();
    try {
      const { controller } = countedController();
      const seen: string[] = [];
      let setLabel: (label: string) => void = () => {};
      function Host() {
        const [label, set] = useState("first");
        setLabel = set;
        return h(MolatEditor, { controller, onChange: () => seen.push(label) });
      }
      await render(h(Host));
      const editor = await mounted();
      typeInto(editor, "a");
      await act(async () => setLabel("second"));
      typeInto(editor, "b");
      expect(seen).toEqual(["first", "second"]);
      expect(listeners.on(editor)).toBe(2);
    } finally {
      listeners.restore();
    }
  });

  it("calls the latest onDocChange, once typing has paused for docChangeDelay", async () => {
    const { controller } = countedController();
    const docs: [string, Doc][] = [];
    let setLabel: (label: string) => void = () => {};
    function Host() {
      const [label, set] = useState("first");
      setLabel = set;
      return h(MolatEditor, { controller, docChangeDelay: 20, onDocChange: (doc) => docs.push([label, doc]) });
    }
    await render(h(Host));
    const editor = await mounted();
    typeInto(editor, "abc");
    expect(docs).toHaveLength(0);
    await act(async () => setLabel("second"));
    await eventually(() => expect(docs).toHaveLength(1));
    expect(docs[0]![0]).toBe("second");
    expect(docText(docs[0]![1])).toBe("abc");
  });

  it("mounts a new view when the controller changes, and lets go of the old one", async () => {
    const one = countedController("one");
    const two = countedController("two");
    let setController: (controller: EditorController) => void = () => {};
    function Host() {
      const [controller, set] = useState<EditorController>(one.controller);
      setController = set;
      return h(MolatEditor, { controller });
    }
    await render(h(Host));
    const editor = await mounted();
    expect(editor.textContent).toBe("one");
    await act(async () => setController(two.controller));
    await eventually(() => expect(editor.textContent).toBe("two"));
    expect(one.activeSubscriptions()).toBe(0);
    expect(two.activeSubscriptions()).toBe(2);
  });

  it("gives a ref handle to the element and its view, and focuses the text box", async () => {
    const { controller } = countedController("hi");
    let handle: MolatEditorHandle | null = null;
    const props: MolatEditorProps = { controller, id: "notes", className: "notes", ref: (value) => void (handle = value) };
    await render(h(MolatEditor, props));
    const editor = await mounted();
    expect(handle!.element).toBe(editor);
    expect(editor.id).toBe("notes");
    expect(editor.className).toBe("notes");
    expect(handle!.view?.dom.parentElement).toBe(editor);
    handle!.focus();
    expect(document.activeElement).toBe(handle!.view?.dom);
  });

  it("hydrates server HTML without a mismatch, then mounts the editor", async () => {
    const { controller } = countedController("hi");
    const app = () => h(StrictMode, null, h(MolatEditor, { controller, id: "notes", "aria-label": "Notes" }));
    const container = document.body.appendChild(document.createElement("div"));
    container.innerHTML = renderToString(app());
    const serverEditor = container.firstElementChild;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let root: Root | undefined;
      await act(async () => {
        root = hydrateRoot(container, app(), { onRecoverableError: (error) => console.error(error) });
      });
      roots.push(root!);
      const editor = await mounted();
      expect(editor).toBe(serverEditor);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("passes backend to the element untouched", async () => {
    const { controller } = countedController();
    const backend = { kind: "local-only" };
    await render(h(MolatEditor, { controller, backend }));
    const editor = (await mounted()) as HTMLElement & { backend?: unknown };
    expect(editor.backend).toBe(backend);
    expect(editor.hasAttribute("backend")).toBe(false);
  });

  it("hands the controller to the toolbar and points the slash menu at the editor by id", async () => {
    const { controller } = countedController();
    await render(
      h("div", null, h(MolatToolbar, { controller }), h(MolatEditor, { controller, id: "notes" }), h(MolatSlashMenu, { controller, surface: "notes" })),
    );
    const editor = await mounted();
    const toolbar = document.querySelector<ToolbarElement>("molat-toolbar")!;
    const slashMenu = document.querySelector<SlashMenuElement>("molat-slash-menu")!;
    await eventually(() => expect(toolbar.controller).toBe(controller));
    await eventually(() => expect(slashMenu.controller).toBe(controller));
    expect(slashMenu.surface).toBe(editor);
  });
});
