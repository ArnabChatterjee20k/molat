// @vitest-environment happy-dom
// The bare <molat-editor> in Svelte 5, through the component docs/frameworks.md shows.
import "../dom.ts";
import { flushSync, hydrate, mount, unmount, type Component } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Doc, EditorChange } from "@molat/engine";
import type { MolatEditor } from "../../src/index.ts";
import { countedController, docText, eventually, typeInto, watchEditorListeners } from "../../../../test-support/typing.ts";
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

describe("<molat-editor> in Svelte 5", () => {
  it("gets its controller as a property, and typing 1,000 characters leaves the markup alone", async () => {
    const { controller, subscriptionsMade } = countedController();
    const changes: EditorChange[] = [];
    render(Editor, { controller, onChange: (change: EditorChange) => changes.push(change) });
    const editor = editors()[0]!;
    expect(editor.controller).toBe(controller);
    expect(editor.hasAttribute("controller")).toBe(false);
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
  });

  it("mount, unmount and remount leaves exactly one editor and no leaked listeners", async () => {
    const listeners = watchEditorListeners();
    try {
      const { controller, activeSubscriptions } = countedController("hi");
      const first = render(Editor, { controller });
      expect(listeners.on(editors()[0]!)).toBe(2);
      unmount(first);
      mounted.splice(mounted.indexOf(first), 1);
      await Promise.resolve();
      expect(activeSubscriptions()).toBe(0);
      expect(editors()).toHaveLength(0);

      render(Editor, { controller });
      expect(editors()).toHaveLength(1);
      expect(listeners.on(editors()[0]!)).toBe(2);
      expect(activeSubscriptions()).toBe(2);
    } finally {
      listeners.restore();
    }
  });

  it("calls the latest callback props, including the debounced doc-change", async () => {
    const { controller } = countedController();
    const seen: string[] = [];
    const docs: [string, Doc][] = [];
    const props = $state({
      controller,
      docChangeDelay: 20,
      onChange: () => void seen.push("first"),
      onDocChange: (doc: Doc) => void docs.push(["first", doc]),
    });
    render(Editor, props);
    const editor = editors()[0]!;
    expect(editor.docChangeDelay).toBe(20); // the delay reached the element
    typeInto(editor, "a");
    props.onChange = () => void seen.push("second");
    props.onDocChange = (doc: Doc) => void docs.push(["second", doc]);
    flushSync();
    typeInto(editor, "b");
    expect(seen).toEqual(["first", "second"]);
    await eventually(() => expect(docs).toHaveLength(1));
    expect(docs[0]![0]).toBe("second");
    expect(docText(docs[0]![1])).toBe("ab");
  });

  it("hydrates server HTML, and sets the controller and listeners", async () => {
    const { controller } = countedController("hi");
    const changes: EditorChange[] = [];
    const target = document.body.appendChild(document.createElement("div"));
    // Server output of the fixture, rendered by svelte/server in svelte-ssr.test.ts.
    target.innerHTML = editorServerHtml;
    const serverEditor = target.querySelector("molat-editor");
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const instance = hydrate(Editor, { target, props: { controller, onChange: (change: EditorChange) => changes.push(change) } });
      mounted.push(instance);
      flushSync();
      expect(editors()).toEqual([serverEditor]);
      expect(editors()[0]!.controller).toBe(controller);
      typeInto(editors()[0]!, "!");
      expect(changes).toHaveLength(1);
      expect(warnings).not.toHaveBeenCalled();
    } finally {
      warnings.mockRestore();
    }
  });
});
