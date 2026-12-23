// @vitest-environment happy-dom
// The bare <molat-editor> in React 19, through the fixture components that docs/frameworks.md shows.
import "../dom.ts";
import { act, Profiler, StrictMode, useState, type ReactNode } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createEditor, type Doc } from "@molat/engine";
import type { MolatEditor, MolatPresentation, SlideChangeDetail } from "../../src/index.ts";
import { settle } from "../dom.ts";
import { docText, eventually, typeInto, watchEditorListeners } from "../../../../test-support/typing.ts";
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
const paragraph = (text: string): Doc => ({ blocks: [{ id: "p1", type: "paragraph", content: text ? [{ text }] : [] }] });

describe("<molat-editor> in React 19", () => {
  it("gets doc as a property, and typing 1,000 characters re-renders nothing", async () => {
    let hostRenders = 0;
    let commits = 0;
    const doc = paragraph("hi");
    function Host() {
      hostRenders++;
      return <Editor doc={doc} />;
    }
    await render(
      <Profiler id="host" onRender={() => void commits++}>
        <Host />
      </Profiler>,
    );
    const editor = editors()[0]!;
    expect(docText(editor.doc!)).toBe("hi");
    expect(editor.hasAttribute("doc")).toBe(false);
    let changes = 0;
    editor.addEventListener("molat-change", () => changes++);
    const [rendersAfterMount, commitsAfterMount] = [hostRenders, commits];

    typeInto(editor, "x".repeat(1000));
    await act(async () => {});

    expect(docText(editor.doc!)).toHaveLength(1002);
    expect(changes).toBe(1000);
    expect(hostRenders - rendersAfterMount).toBe(0);
    expect(commits - commitsAfterMount).toBe(0);
  });

  it("reports the last keystrokes of a note when the element is keyed per note and the host switches notes", async () => {
    const saved: Record<string, string> = {};
    const notes: Record<string, Doc> = { a: paragraph("note A"), b: paragraph("note B") };
    let show: (id: string) => void = () => {};
    function Host() {
      const [id, setId] = useState("a");
      show = setId;
      return <Editor key={id} doc={notes[id]} onDocChange={(doc) => (saved[id] = docText(doc))} />;
    }
    await render(<Host />);
    const first = editors()[0]!;
    first.docChangeDelay = 10_000;
    typeInto(first, "!");
    await act(async () => show("b"));
    expect(docText(editors()[0]!.doc!)).toBe("note B");
    expect(saved).toEqual({ a: "!note A" });
  });

  it("round-trips a controlled doc (onDocChange={setDoc}) without replacing the editor or moving the caret", async () => {
    const rendered: Doc[] = [];
    function Host() {
      const [doc, setDoc] = useState(() => paragraph(""));
      rendered.push(doc);
      return <Editor doc={doc} onDocChange={setDoc} />;
    }
    await render(<Host />);
    const editor = editors()[0]!;
    editor.docChangeDelay = 10;
    const controller = editor.controller;
    typeInto(editor, "ab");
    await eventually(() => expect(rendered.map(docText)).toContain("ab")); // the host re-rendered with the report
    typeInto(editor, "c");
    expect(editor.controller).toBe(controller);
    expect(docText(editor.doc!)).toBe("abc");
  });

  it("StrictMode mount, unmount and remount leaves exactly one editor and no leaked listeners", async () => {
    const listeners = watchEditorListeners();
    try {
      const reports: Doc[] = [];
      const first = await render(<Editor doc={paragraph("hi")} onDocChange={(doc) => reports.push(doc)} />);
      const firstEditor = editors()[0]!;
      expect(listeners.on(firstEditor)).toBe(1);
      expect(firstEditor.querySelectorAll(".molat-editor-surface")).toHaveLength(1);
      firstEditor.docChangeDelay = 0;
      typeInto(firstEditor, "!");
      await eventually(() => expect(reports).toHaveLength(1)); // one listener, even after StrictMode's second pass

      await act(async () => first.unmount());
      roots.splice(roots.indexOf(first), 1);
      await Promise.resolve(); // the element lets go of its view a microtask after leaving the page
      expect(firstEditor.view).toBeNull();
      expect(editors()).toHaveLength(0);

      await render(<Editor doc={paragraph("again")} />);
      expect(editors()).toHaveLength(1);
      expect(listeners.on(editors()[0]!)).toBe(1);
      expect(editors()[0]!.querySelectorAll(".molat-editor-surface")).toHaveLength(1);
      expect(editors()[0]!.textContent).toBe("again");
    } finally {
      listeners.restore();
    }
  });

  it("calls the latest onDocChange after the host re-renders", async () => {
    const reports: [string, Doc][] = [];
    let setLabel: (label: string) => void = () => {};
    const doc = paragraph("");
    function Host() {
      const [label, set] = useState("first");
      setLabel = set;
      return <Editor doc={doc} onDocChange={(next) => reports.push([label, next])} />;
    }
    await render(<Host />);
    const editor = editors()[0]!;
    editor.docChangeDelay = 0;
    await act(async () => setLabel("second"));
    typeInto(editor, "a");
    await eventually(() => expect(reports).toHaveLength(1));
    expect(reports[0]![0]).toBe("second");
    expect(docText(reports[0]![1])).toBe("a");
  });

  it("hydrating with props: React 19 sets neither the property nor the listener, so SSR apps use a ref callback", async () => {
    const reports: Doc[] = [];
    const app = () => <Editor doc={paragraph("hi")} onDocChange={(doc) => reports.push(doc)} />;
    const container = document.body.appendChild(document.createElement("div"));
    container.innerHTML = renderToString(app());
    await act(async () => void roots.push(hydrateRoot(container, app())));
    const editor = editors()[0]!;
    // If React starts setting properties on hydration, this fails: then docs/frameworks.md can drop the workaround.
    expect(editor.doc).toBeNull();
    editor.value = "";
    editor.docChangeDelay = 0;
    typeInto(editor, "!");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reports).toHaveLength(0);
  });

  it("hydrating with a ref callback: no mismatch, the document shows, and reports arrive", async () => {
    const reports: Doc[] = [];
    const app = () => <ServerRenderedEditor doc={paragraph("hi")} onDocChange={(doc) => reports.push(doc)} />;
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
      expect(editor.textContent).toBe("hi");
      editor.docChangeDelay = 0;
      typeInto(editor, "!");
      await eventually(() => expect(reports.map(docText)).toEqual(["!hi"]));
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });
});

describe("elements that fill themselves in before React hydrates", () => {
  const drawsItself = { dangerouslySetInnerHTML: { __html: "" }, suppressHydrationWarning: true };
  const hydrate = async (app: ReactNode): Promise<{ isKept: boolean; errors: unknown[] }> => {
    const container = document.body.appendChild(document.createElement("div"));
    container.innerHTML = renderToString(app);
    const fromServer = container.firstElementChild!;
    expect(fromServer.childElementCount).toBeGreaterThan(0);
    const errors: unknown[] = [];
    await act(async () => void roots.push(hydrateRoot(container, app, { onRecoverableError: (error) => errors.push(error) })));
    return { isKept: container.firstElementChild === fromServer, errors };
  };
  const value = JSON.stringify(paragraph("hi"));

  it("are left alone with the two props docs/frameworks.md gives them", async () => {
    expect(await hydrate(<molat-toolbar {...drawsItself} />)).toEqual({ isKept: true, errors: [] });
    expect(await hydrate(<molat-editor value={value} {...drawsItself} />)).toEqual({ isKept: true, errors: [] });
  });

  // If React starts accepting them as they are, this fails: then docs/frameworks.md can drop the props.
  it("are drawn again without the props", async () => {
    expect(await hydrate(<molat-toolbar />)).toMatchObject({ isKept: false, errors: [expect.any(Error)] });
    expect(await hydrate(<molat-editor value={value} />)).toMatchObject({ isKept: false, errors: [expect.any(Error)] });
  });
});

describe("<molat-presentation> in React 19", () => {
  it("gets controller as a property and calls onslidechange and onpresentationclose", async () => {
    const controller = createEditor({ doc: { blocks: [{ id: "a", type: "heading", attrs: { level: 1 }, content: [{ text: "A" }] }, { id: "b", type: "heading", attrs: { level: 1 }, content: [{ text: "B" }] }] } });
    const changes: SlideChangeDetail[] = [];
    let closes = 0;
    await render(<molat-presentation controller={controller} heading-level={1} onslidechange={(event) => changes.push(event.detail)} onpresentationclose={() => void closes++} />);
    const presentation = document.querySelector<MolatPresentation>("molat-presentation")!;
    expect(presentation.controller).toBe(controller);
    await settle();
    presentation.open();
    presentation.next();
    await settle();
    expect(changes.at(-1)).toMatchObject({ index: 1, via: "api" });
    presentation.close();
    await settle();
    expect(closes).toBe(1);
  });
});
