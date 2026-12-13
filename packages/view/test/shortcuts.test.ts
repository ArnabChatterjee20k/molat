// @vitest-environment happy-dom
// List shortcuts on the number row: matched by the physical key, whatever character the layout gives it.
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
