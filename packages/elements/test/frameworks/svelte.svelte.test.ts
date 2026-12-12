// @vitest-environment happy-dom
// The bare <molat-editor> in Svelte 5, through the component docs/frameworks.md shows.
import "../dom.ts";
import { flushSync, hydrate, mount, unmount, type Component } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Doc } from "@molat/engine";
import type { MolatEditor } from "../../src/index.ts";
import { docText, eventually, typeInto, watchEditorListeners } from "../../../../test-support/typing.ts";
import Editor from "./fixtures/Editor.svelte";
import { editorServerHtml } from "./fixtures/server-html.ts";

const mounted: Record<string, unknown>[] = [];
afterEach(() => {
  for (const instance of mounted.splice(0)) unmount(instance);
  document.body.replaceChildren();
});

function render<Props extends Record<string, any>>(component: Component<Props>, props: Props) {
  const instance = mount(component, { target: document.body.appendChild(document.createElement("div")), props });
  mounted.push(instance);
  flushSync();
  return instance;
}

const editors = () => [...document.querySelectorAll<MolatEditor>("molat-editor")];
const paragraph = (text: string): Doc => ({ blocks: [{ id: "p1", type: "paragraph", content: text ? [{ text }] : [] }] });

/** Props as `<Editor bind:doc>` passes them: reads and writes go to the parent's state. */
function boundDoc(initial: Doc) {
  let doc = $state(initial); // hands the element back a proxied copy of what it reported
  const writes: Doc[] = [];
  return {
    props: {
      get doc() {
        return doc;
      },
      set doc(next: Doc | undefined) {
        writes.push(next!);
        doc = next!;
      },
    },
    writes,
  };
}

describe("<molat-editor> in Svelte 5", () => {
  it("gets doc as a property, and typing 1,000 characters leaves the markup alone", async () => {
    render(Editor, { doc: paragraph("hi") });
    const editor = editors()[0]!;
    expect(docText(editor.doc!)).toBe("hi");
    let changes = 0;
    editor.addEventListener("molat-change", () => changes++);
    const hostUpdates: MutationRecord[] = [];
    const observer = new MutationObserver((records) => hostUpdates.push(...records));
    observer.observe(editor, { attributes: true });
    observer.observe(editor.parentElement!, { childList: true });

    typeInto(editor, "x".repeat(1000));
    flushSync();
    await Promise.resolve();
    observer.disconnect();

    expect(docText(editor.doc!)).toHaveLength(1002);
    expect(changes).toBe(1000);
    expect(hostUpdates).toHaveLength(0);
  });

  it("round-trips bind:doc without replacing the editor or moving the caret", async () => {
    const { props, writes } = boundDoc(paragraph(""));
    render(Editor, props);
    const editor = editors()[0]!;
    editor.docChangeDelay = 10;
    const controller = editor.controller;
    typeInto(editor, "ab");
    await eventually(() => expect(writes.map(docText)).toEqual(["ab"])); // the report reached the parent
    flushSync();
    typeInto(editor, "c");
    expect(editor.controller).toBe(controller);
    expect(docText(editor.doc!)).toBe("abc");
  });

  it("mount, unmount and remount leaves exactly one editor and no leaked listeners", async () => {
    const listeners = watchEditorListeners();
    try {
      const first = render(Editor, { doc: paragraph("hi") });
      const firstEditor = editors()[0]!;
      expect(listeners.on(firstEditor)).toBe(1);
      expect(firstEditor.querySelectorAll(".molat-editor-surface")).toHaveLength(1);
      unmount(first);
      mounted.splice(mounted.indexOf(first), 1);
      await Promise.resolve(); // the element lets go of its view a microtask after leaving the page
      expect(firstEditor.view).toBeNull();
      expect(editors()).toHaveLength(0);

      render(Editor, { doc: paragraph("again") });
      expect(editors()).toHaveLength(1);
      expect(listeners.on(editors()[0]!)).toBe(1);
      expect(editors()[0]!.querySelectorAll(".molat-editor-surface")).toHaveLength(1);
      expect(editors()[0]!.textContent).toBe("again");
    } finally {
      listeners.restore();
    }
  });

  it("hydrates server HTML, shows the document, and reports changes", async () => {
    const { props, writes } = boundDoc(paragraph("hi"));
    const target = document.body.appendChild(document.createElement("div"));
    // Server output of the fixture, rendered by svelte/server in svelte-ssr.test.ts.
    target.innerHTML = editorServerHtml;
    const serverEditor = target.querySelector("molat-editor");
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mounted.push(hydrate(Editor, { target, props }));
      flushSync();
      expect(editors()).toEqual([serverEditor]);
      const editor = editors()[0]!;
      expect(editor.textContent).toBe("hi");
      editor.docChangeDelay = 0;
      typeInto(editor, "!");
      await eventually(() => expect(writes.map(docText)).toEqual(["!hi"]));
      expect(warnings).not.toHaveBeenCalled();
    } finally {
      warnings.mockRestore();
    }
  });
});
