// @vitest-environment happy-dom
// The bare <molat-editor> in React 19, through the fixture component that docs/frameworks.md shows.
import "../dom.ts";
import { act, Profiler, StrictMode, useState, type ReactNode } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Doc, EditorChange } from "@molat/engine";
import type { MolatEditor } from "../../src/index.ts";
import { countedController, docText, typeInto, watchEditorListeners } from "../../../../test-support/typing.ts";
import { Editor } from "./fixtures/Editor.tsx";
import { ServerRenderedEditor } from "./fixtures/ServerRenderedEditor.tsx";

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
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  await act(async () => root.render(<StrictMode>{node}</StrictMode>));
  return root;
}

const editors = () => [...document.querySelectorAll<MolatEditor>("molat-editor")];

describe("<molat-editor> in React 19", () => {
  it("gets its controller as a property, and typing 1,000 characters re-renders nothing", async () => {
    const { controller, subscriptionsMade, activeSubscriptions } = countedController();
    const changes: EditorChange[] = [];
    let hostRenders = 0;
    let commits = 0;
    function Host() {
      hostRenders++;
      return <Editor controller={controller} onChange={(change) => changes.push(change)} />;
    }
    await render(
      <Profiler id="host" onRender={() => void commits++}>
        <Host />
      </Profiler>,
    );
    const editor = editors()[0]!;
    expect(editor.controller).toBe(controller);
    expect(editor.hasAttribute("controller")).toBe(false);
    const [rendersAfterMount, commitsAfterMount] = [hostRenders, commits];

    typeInto(editor, "x".repeat(1000));
    await act(async () => {});

    expect(docText(controller.doc)).toHaveLength(1000);
    expect(changes).toHaveLength(1000);
    expect(hostRenders - rendersAfterMount).toBe(0);
    expect(commits - commitsAfterMount).toBe(0);
    expect(subscriptionsMade()).toBe(2); // one view, one element: StrictMode doesn't mount twice
    expect(activeSubscriptions()).toBe(2);
  });

  it("StrictMode mount, unmount and remount leaves exactly one editor and no leaked listeners", async () => {
    const listeners = watchEditorListeners();
    try {
      const { controller, activeSubscriptions } = countedController("hi");
      const changes: EditorChange[] = [];
      const first = await render(<Editor controller={controller} onChange={(change) => changes.push(change)} />);
      const firstEditor = editors()[0]!;
      expect(listeners.on(firstEditor)).toBe(2);
      typeInto(firstEditor, "!");
      expect(changes).toHaveLength(1); // one listener per event, even after StrictMode's second pass

      await act(async () => first.unmount());
      roots.splice(roots.indexOf(first), 1);
      await Promise.resolve(); // the element lets go of its view a microtask after leaving the page
      expect(activeSubscriptions()).toBe(0);
      expect(editors()).toHaveLength(0);

      await render(<Editor controller={controller} />);
      expect(editors()).toHaveLength(1);
      expect(listeners.on(editors()[0]!)).toBe(2);
      expect(activeSubscriptions()).toBe(2);
      expect(editors()[0]!.textContent).toBe("hi!");
    } finally {
      listeners.restore();
    }
  });

  it("calls the latest handlers after the host re-renders", async () => {
    const { controller } = countedController();
    const seen: string[] = [];
    const docs: [string, Doc][] = [];
    let setLabel: (label: string) => void = () => {};
    function Host() {
      const [label, set] = useState("first");
      setLabel = set;
      return <Editor controller={controller} docChangeDelay={20} onChange={() => seen.push(label)} onDocChange={(doc) => docs.push([label, doc])} />;
    }
    await render(<Host />);
    const editor = editors()[0]!;
    expect(editor.docChangeDelay).toBe(20); // the delay reached the element
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      typeInto(editor, "a");
      const stallUntil = Date.now() + 25; // a loaded machine: wall time passes the delay between keystrokes
      while (Date.now() < stallUntil);
      await act(async () => setLabel("second"));
      typeInto(editor, "b");
      expect(seen).toEqual(["first", "second"]);
      vi.advanceTimersByTime(19);
      expect(docs).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(docs).toHaveLength(1);
      expect(docs[0]![0]).toBe("second");
      expect(docText(docs[0]![1])).toBe("ab");
    } finally {
      vi.useRealTimers();
    }
  });

  it("hydrating with props: React 19 sets neither the property nor the listener, so SSR apps use a ref callback", async () => {
    const { controller } = countedController("hi");
    const changes: EditorChange[] = [];
    const app = () => <Editor controller={controller} onChange={(change) => changes.push(change)} />;
    const container = document.body.appendChild(document.createElement("div"));
    container.innerHTML = renderToString(app());
    await act(async () => void roots.push(hydrateRoot(container, app())));
    const editor = editors()[0]!;
    // If React starts setting properties on hydration, this fails: then docs/frameworks.md can drop the ref callback.
    expect(editor.controller).toBeNull();
    editor.controller = controller;
    typeInto(editor, "!");
    expect(changes).toHaveLength(0);
  });

  it("hydrating with a ref callback: no mismatch, the controller is set, and events arrive", async () => {
    const { controller, activeSubscriptions } = countedController("hi");
    const changes: EditorChange[] = [];
    const app = () => <ServerRenderedEditor controller={controller} onChange={(change) => changes.push(change)} />;
    const container = document.body.appendChild(document.createElement("div"));
    container.innerHTML = renderToString(app());
    const serverEditor = container.firstElementChild;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await act(async () => {
        roots.push(hydrateRoot(container, <StrictMode>{app()}</StrictMode>, { onRecoverableError: (error) => console.error(error) }));
      });
      expect(editors()).toEqual([serverEditor]);
      const editor = editors()[0]!;
      expect(editor.controller).toBe(controller);
      expect(editor.textContent).toBe("hi");
      typeInto(editor, "!");
      expect(changes).toHaveLength(1);
      expect(activeSubscriptions()).toBe(2);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });
});
