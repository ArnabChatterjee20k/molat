// @vitest-environment happy-dom
// Shortcuts and keyboard layouts: number-row keys are matched by position, letters by the character the
// layout gives them, falling back to position when that character is a letter of another script.
import { createEditor, type Editor } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { keyNameOf } from "../src/keymap.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function mount(): { el: HTMLElement; editor: Editor } {
  const el = document.createElement("div");
  document.body.append(el);
  const editor = createEditor({
    doc: { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "item" }] }] },
    selection: { kind: "text", anchor: { blockId: "p1", offset: 2 }, head: { blockId: "p1", offset: 2 } },
  });
  view = mountView(el, editor, { input: "contenteditable" });
  el.focus();
  return { el, editor };
}

/** Ctrl (not on Apple) + Shift + a number-row key, giving `key` on the layout in use. */
function press(el: HTMLElement, digit: number, key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, code: `Digit${digit}`, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
  el.dispatchEvent(event);
  return event;
}

const listType = (editor: Editor) => editor.doc.blocks[0]!.type;

describe("list shortcuts", () => {
  it.each([
    [8, "*", "bullet_list"],
    [7, "&", "ordered_list"],
    [9, "(", "task_list"],
  ])("Mod+Shift+%i (US layout: %s) makes a %s, and again turns it back", (digit, key, type) => {
    const { el, editor } = mount();
    const event = press(el, digit, key);
    expect(event.defaultPrevented).toBe(true);
    expect(listType(editor)).toBe(type);
    press(el, digit, key);
    expect(listType(editor)).toBe("paragraph");
  });

  it("matches the number row on layouts where Shift gives the digit (French AZERTY)", () => {
    const { el, editor } = mount();
    press(el, 8, "8");
    expect(listType(editor)).toBe("bullet_list");
  });

  it("reads the number row by position only with Ctrl or Cmd, so typed symbols keep their names", () => {
    const typed = new KeyboardEvent("keydown", { key: "*", code: "Digit8", shiftKey: true });
    expect(keyNameOf(typed, false)).toBe("Shift-*");
    const shortcut = new KeyboardEvent("keydown", { key: "*", code: "Digit8", metaKey: true, shiftKey: true });
    expect(keyNameOf(shortcut, true)).toBe("Mod-Shift-8");
  });

  it("leaves AltGr+digit (Ctrl+Alt on Windows) to type its character, like German AltGr+7 for {", () => {
    const { el, editor } = mount();
    const event = new KeyboardEvent("keydown", { key: "{", code: "Digit7", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    expect(keyNameOf(event, false)).toBe("Alt-Mod-7");
    expect(event.defaultPrevented).toBe(false);
    expect(listType(editor)).toBe("paragraph");
    const shifted = new KeyboardEvent("keydown", { key: "}", code: "Digit0", ctrlKey: true, altKey: true, shiftKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(shifted);
    expect(shifted.defaultPrevented).toBe(false);
  });
});

describe("letter shortcuts across layouts", () => {
  const isBold = (editor: Editor) => editor.isActive("bold");
  function selectAll(editor: Editor): void {
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: { kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: "p1", offset: 4 } } });
  }
  function pressLetter(el: HTMLElement, key: string, code: string, options: KeyboardEventInit = { ctrlKey: true }): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true, ...options });
    el.dispatchEvent(event);
    return event;
  }

  it("US: Ctrl+B is bold", () => {
    const { el, editor } = mount();
    selectAll(editor);
    expect(pressLetter(el, "b", "KeyB").defaultPrevented).toBe(true);
    expect(isBold(editor)).toBe(true);
  });

  it("Dvorak: the key labelled B is bold, wherever it sits, and the key at QWERTY's B is what it says (X)", () => {
    const { el, editor } = mount();
    selectAll(editor);
    // On Dvorak, B is at QWERTY's N, and QWERTY's B gives X.
    expect(keyNameOf(new KeyboardEvent("keydown", { key: "x", code: "KeyB", ctrlKey: true }), false)).toBe("Mod-x");
    pressLetter(el, "x", "KeyB");
    expect(isBold(editor)).toBe(false);
    pressLetter(el, "b", "KeyN");
    expect(isBold(editor)).toBe(true);
  });

  it("Russian: Ctrl and the key at B (и) is bold, Ctrl+Shift and the key at X (Ч) is strikethrough", () => {
    const { el, editor } = mount();
    selectAll(editor);
    expect(pressLetter(el, "и", "KeyB").defaultPrevented).toBe(true);
    expect(isBold(editor)).toBe(true);
    pressLetter(el, "Ч", "KeyX", { ctrlKey: true, shiftKey: true });
    expect(editor.isActive("strike")).toBe(true);
  });

  it("Russian on a Mac: Cmd and the key at B (и) is bold", () => {
    expect(keyNameOf(new KeyboardEvent("keydown", { key: "и", code: "KeyB", metaKey: true }), true)).toBe("Mod-b");
  });

  it("Hindi (InScript): a key that gives a vowel sign counts too, so Ctrl and the key at E (ा) is code", () => {
    expect(keyNameOf(new KeyboardEvent("keydown", { key: "\u093e", code: "KeyE", ctrlKey: true }), false)).toBe("Mod-e");
  });

  it("Arabic: the key at B gives two letters (لا), and Ctrl with it is still bold", () => {
    const { el, editor } = mount();
    selectAll(editor);
    expect(pressLetter(el, "\u0644\u0627", "KeyB").defaultPrevented).toBe(true);
    expect(isBold(editor)).toBe(true);
  });

  it.each([
    ["BÉPO", "à", "KeyZ", "Mod-à"],
    ["BÉPO", "é", "KeyW", "Mod-é"],
    ["Neo2", "ü", "KeyZ", "Mod-ü"],
    ["Turkish F", "ç", "KeyB", "Mod-ç"],
    ["Turkish F", "ğ", "KeyE", "Mod-ğ"],
    ["Turkish Q", "ı", "KeyI", "Mod-ı"],
  ])("%s: Ctrl with the accented Latin letter %s (at %s) keeps its label, so no shortcut at that position fires", (_layout, key, code, name) => {
    expect(keyNameOf(new KeyboardEvent("keydown", { key, code, ctrlKey: true }), false)).toBe(name);
  });

  it("BÉPO and Turkish F: Ctrl+à doesn't undo and Ctrl+ç doesn't make bold, though they sit at QWERTY's Z and B", () => {
    const { el, editor } = mount();
    selectAll(editor);
    expect(pressLetter(el, "ç", "KeyB").defaultPrevented).toBe(false);
    expect(isBold(editor)).toBe(false);
    editor.run("toggleMark", { type: "bold" });
    expect(pressLetter(el, "à", "KeyZ").defaultPrevented).toBe(false);
    expect(isBold(editor)).toBe(true);
  });

  it("falls back to position only for letters of another script, with Ctrl or Cmd", () => {
    // French AZERTY: the key at QWERTY's M gives a comma, so Ctrl+, stays Ctrl+, not Mod+M.
    expect(keyNameOf(new KeyboardEvent("keydown", { key: ",", code: "KeyM", ctrlKey: true }), false)).toBe("Mod-,");
    // Typing Cyrillic without Ctrl keeps the character.
    expect(keyNameOf(new KeyboardEvent("keydown", { key: "и", code: "KeyB" }), false)).toBe("и");
    expect(keyNameOf(new KeyboardEvent("keydown", { key: "Ч", code: "KeyX", shiftKey: true }), false)).toBe("Shift-ч");
  });

  it("leaves the number row as it was: Ctrl+Shift+8 on a Russian layout is still a bulleted list", () => {
    const { el, editor } = mount();
    press(el, 8, "*");
    expect(listType(editor)).toBe("bullet_list");
  });
});
