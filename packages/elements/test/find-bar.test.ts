// @vitest-environment happy-dom
// <molat-find-bar>: opened from the text, steps through matches, replaces, and follows other people's edits.
import { bindEditor, bindYDoc, readDoc } from "@molat/sync";
import { contentText, createEditor, type Block, type Editor, type Selection } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import "../src/index.ts";
import type { MolatEditor, MolatFindBar, MolatToolbar } from "../src/index.ts";
import { button, cleanup, settle } from "./dom.ts";
import { caret, paragraph, range } from "./editor.ts";

afterEach(async () => {
  vi.useRealTimers();
  await cleanup();
});

async function open(blocks: Block[], { selection, readOnly = false, bar = true }: { selection?: Selection; readOnly?: boolean; bar?: boolean } = {}) {
  const editor = createEditor({ doc: { blocks }, ...(selection ? { selection } : {}) });
  return { editor, ...(await show(editor, readOnly, bar)) };
}

async function show(editor: Editor, readOnly = false, hasBar = true) {
  const pane = document.createElement("section");
  pane.innerHTML = `<molat-toolbar></molat-toolbar>${hasBar ? "<molat-find-bar></molat-find-bar>" : ""}<molat-editor></molat-editor>`;
  document.body.append(pane);
  const element = pane.querySelector<MolatEditor>("molat-editor")!;
  const bar = pane.querySelector<MolatFindBar>("molat-find-bar")!;
  element.readOnly = readOnly;
  element.controller = editor;
  if (hasBar) bar.controller = editor;
  pane.querySelector<MolatToolbar>("molat-toolbar")!.controller = editor;
  await settle();
  const surface = element.view!.dom;
  surface.focus();
  const field = (name: string) => bar.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  return {
    pane,
    element,
    bar,
    surface,
    field,
    count: () => bar.querySelector(".molat-find-count")!.textContent,
    problem: () => bar.querySelector(".molat-find-problem")!.textContent,
    type: (name: string, text: string) => {
      field(name).value = text;
      field(name).dispatchEvent(new Event("input", { bubbles: true }));
    },
  };
}

const codes: Record<string, string> = { f: "KeyF", g: "KeyG" };
/** Presses a key, "mod+shift+g" style; returns whether it was taken. */
function press(target: Element, keys: string): boolean {
  const parts = keys.split("+");
  const key = parts.pop()!;
  const event = new KeyboardEvent("keydown", { key, code: codes[key] ?? key, ctrlKey: parts.includes("mod"), altKey: parts.includes("alt"), shiftKey: parts.includes("shift"), bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

const texts = (editor: Editor) => editor.doc.blocks.map((block) => contentText(block.content ?? []));
const three = () => [paragraph("cat one", undefined, "a"), paragraph("Cat two cats", undefined, "b")];

describe("finding", () => {
  test("Mod+F opens the bar in its field; Enter and Shift+Enter step through the matches and wrap", async () => {
    const { surface, bar, field, count, type } = await open(three(), { selection: caret("b", 0) });
    expect(bar.isOpen).toBe(false);
    expect(press(surface, "mod+f")).toBe(true);
    expect(bar.isOpen).toBe(true);
    expect(document.activeElement).toBe(field("find"));
    expect(count()).toBe("");
    type("find", "cat");
    expect(count()).toBe("2 of 3");
    press(field("find"), "Enter");
    expect(count()).toBe("3 of 3");
    press(field("find"), "Enter");
    expect(count()).toBe("1 of 3");
    press(field("find"), "shift+Enter");
    expect(count()).toBe("3 of 3");
    press(field("find"), "mod+g");
    press(field("find"), "mod+shift+g");
    expect(count()).toBe("3 of 3");
    type("find", "dog");
    expect(count()).toBe("No results");
  });

  test("Escape closes it, puts the caret on the current match and gives the text focus back", async () => {
    const { editor, surface, bar, field, type } = await open(three());
    press(surface, "mod+f");
    type("find", "two");
    press(field("find"), "Escape");
    expect(bar.isOpen).toBe(false);
    expect(editor.selection).toEqual(caret("b", 4));
    expect(document.activeElement).toBe(surface);
    expect(editor.can("undo")).toBe(false);
  });

  test("with nothing found, Escape leaves the selection as it was", async () => {
    const { editor, surface, field, type } = await open(three(), { selection: caret("a", 2) });
    press(surface, "mod+f");
    type("find", "zebra");
    press(field("find"), "Escape");
    expect(editor.selection).toEqual(caret("a", 2));
  });

  test("looks for the selected text, and starts from it", async () => {
    const { surface, field, count } = await open(three(), { selection: range("b", 8, 11) });
    press(surface, "mod+f");
    expect(field("find").value).toBe("cat");
    expect(count()).toBe("3 of 3");
  });

  test("Match case and Whole word narrow it", async () => {
    const { surface, bar, count, type } = await open(three());
    press(surface, "mod+f");
    type("find", "cat");
    button(bar, "Match case").click();
    await settle();
    expect(count()).toBe("1 of 2");
    button(bar, "Whole word").click();
    await settle();
    expect(count()).toBe("1 of 1");
    expect(button(bar, "Whole word").getAttribute("aria-pressed")).toBe("true");
  });

  test("Mod+G in the text goes on from the caret with what was looked for last", async () => {
    const { editor, surface, bar, field, count, type } = await open(three());
    press(surface, "mod+f");
    type("find", "cat");
    press(field("find"), "Escape");
    expect(press(surface, "mod+g")).toBe(true);
    expect(bar.isOpen).toBe(true);
    expect(count()).toBe("2 of 3");
    press(field("find"), "Escape");
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: caret("b", 5) });
    press(surface, "mod+g");
    expect(count()).toBe("3 of 3");
    press(field("find"), "Escape");
    press(surface, "mod+shift+g");
    expect(count()).toBe("2 of 3");
  });

  test("with no find bar for the editor, the keys stay the browser's and the toolbar has no Find button", async () => {
    const { surface, pane } = await open(three(), { bar: false });
    for (const keys of ["mod+f", "mod+alt+f", "mod+g", "mod+shift+g"]) expect(press(surface, keys), keys).toBe(false);
    expect(button(pane, "Find").closest("[data-find-control]")!.hasAttribute("hidden")).toBe(true);
  });

  test("each editor's keys and Find button open its own bar", async () => {
    const one = await open(three());
    const two = await open(three());
    press(two.surface, "mod+f");
    expect([one.bar.isOpen, two.bar.isOpen]).toEqual([false, true]);
    expect(button(one.pane, "Find").closest("[data-find-control]")!.hasAttribute("hidden")).toBe(false);
    button(one.pane, "Find").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(one.bar.isOpen).toBe(true);
    expect(document.activeElement).toBe(one.field("find"));
  });
});

describe("replacing", () => {
  test("Mod+Alt+F shows the replace field; Enter there replaces the current match and goes on to the next", async () => {
    const { editor, surface, field, count, type } = await open(three());
    expect(press(surface, "mod+alt+f")).toBe(true);
    await settle();
    type("find", "cat");
    // Holds what is looked for: the new text isn't replaced again.
    type("replacement", "cat cat");
    press(field("replacement"), "Enter");
    expect(texts(editor)).toEqual(["cat cat one", "Cat two cats"]);
    expect(count()).toBe("3 of 4");
    press(field("replacement"), "Enter");
    press(field("replacement"), "Enter");
    expect(texts(editor)).toEqual(["cat cat one", "cat cat two cat cats"]);
    expect(count()).toBe("1 of 6");
  });

  test("Replace all is one undo step", async () => {
    const { editor, surface, bar, count, type } = await open(three());
    press(surface, "mod+alt+f");
    await settle();
    type("find", "cat");
    type("replacement", "dog");
    [...bar.querySelectorAll("button")].find((candidate) => candidate.textContent === "Replace all")!.click();
    expect(texts(editor)).toEqual(["dog one", "dog two dogs"]);
    expect(count()).toBe("No results");
    editor.command("undo");
    expect(texts(editor)).toEqual(["cat one", "Cat two cats"]);
    expect(editor.can("undo")).toBe(false);
  });

  test("in suggestion mode it suggests, and goes on after the struck text", async () => {
    const { editor, surface, field, count, type } = await open(three());
    editor.command("setSuggesting", { on: true });
    press(surface, "mod+alt+f");
    await settle();
    type("find", "cat");
    type("replacement", "dog");
    press(field("replacement"), "Enter");
    expect(texts(editor)).toEqual(["catdog one", "Cat two cats"]);
    expect(count()).toBe("1 of 2");
  });

  test("says when the text can't be changed", async () => {
    const { editor, surface, bar, problem, type } = await open([paragraph("x", undefined, "a"), { id: "u", type: "future", content: [{ text: "cat" }] }]);
    press(surface, "mod+alt+f");
    await settle();
    type("find", "cat");
    bar.replaceCurrent();
    expect(problem()).toBe("None of this text can be changed here.");
    expect(texts(editor)[1]).toBe("cat");
  });

  test("read-only, it finds and doesn't replace, also when it becomes read-only while open", async () => {
    const { editor, element, pane, surface, bar, field, count, type } = await open(three(), { readOnly: true });
    expect(button(pane, "Find").getAttribute("aria-disabled")).not.toBe("true");
    const isReplaceShown = () => !bar.querySelector<HTMLElement>("[data-replace]")!.hidden;
    press(surface, "mod+alt+f");
    await settle();
    type("find", "cat");
    expect(count()).toBe("1 of 3");
    expect(isReplaceShown()).toBe(false);
    element.readOnly = false;
    press(field("find"), "mod+alt+f");
    expect(isReplaceShown()).toBe(true);
    expect(document.activeElement).toBe(field("replacement"));
    element.readOnly = true;
    expect(isReplaceShown()).toBe(false);
    expect(document.activeElement).toBe(field("find"));
    bar.replaceAll();
    expect(texts(editor)).toEqual(["cat one", "Cat two cats"]);
  });
});

describe("two people", () => {
  /** Two editors on one document, whose copies get each other's changes when `sync` is called. */
  function pair() {
    const ydocs = [new Y.Doc(), new Y.Doc()] as const;
    const writer = bindYDoc(ydocs[0], { onRemoteTransaction: () => {} });
    writer.applyOperations(three().map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })));
    writer.destroy();
    const sync = () => {
      for (const [from, to] of [ydocs, [...ydocs].reverse()] as [Y.Doc, Y.Doc][]) Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
    };
    sync();
    const [a, b] = ydocs.map((ydoc, i) => {
      const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: `u${i}` } });
      bindEditor(ydoc, editor, { canWrite: true });
      return editor;
    }) as [Editor, Editor];
    return { a, b, sync };
  }

  test("matches follow the other person's edits, and the current one stays the same text", async () => {
    const { a, b, sync } = pair();
    const { surface, field, count, type } = await show(a);
    press(surface, "mod+f");
    type("find", "cat");
    press(field("find"), "Enter");
    expect(count()).toBe("2 of 3");
    vi.useFakeTimers();
    b.apply({ ops: [{ type: "insert_inline", blockId: "b", offset: 0, inlines: [{ text: "a cat, " }] }], actor: b.actor });
    sync();
    expect(count()).toBe("2 of 3");
    vi.advanceTimersByTime(200);
    expect(count()).toBe("3 of 4");
    b.apply({ ops: [{ type: "remove_block", blockId: "b" }], actor: b.actor });
    sync();
    vi.advanceTimersByTime(200);
    expect(count()).toBe("1 of 1");
  });

  test("replacing while the other person edits the same text leaves both copies the same, and undo takes back only the replacing", async () => {
    const { a, b, sync } = pair();
    const { surface, bar, type } = await show(a);
    press(surface, "mod+alt+f");
    await settle();
    type("find", "cat");
    type("replacement", "dog");
    b.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 7, inlines: [{ text: "!" }] }], actor: b.actor });
    bar.replaceAll();
    sync();
    expect(texts(a)).toEqual(["dog one!", "dog two dogs"]);
    expect(a.doc).toEqual(b.doc);
    // An edit not searched yet: replacing looks again first.
    b.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 4, inlines: [{ text: "cat " }] }], actor: b.actor });
    sync();
    bar.replaceAll();
    sync();
    expect(texts(a)).toEqual(["dog dog one!", "dog two dogs"]);
    a.command("undo");
    a.command("undo");
    sync();
    expect(texts(a)).toEqual(["cat cat one!", "Cat two cats"]);
    expect(a.doc).toEqual(b.doc);
  });
});

test("leaves the page clean when it goes, or gets another controller", async () => {
  const { surface, bar, type } = await open(three());
  press(surface, "mod+f");
  type("find", "cat");
  bar.controller = createEditor({ doc: { blocks: three() } });
  expect(bar.isOpen).toBe(false);
  bar.open();
  expect(bar.isOpen).toBe(true);
  bar.remove();
  expect(bar.isOpen).toBe(false);
});
