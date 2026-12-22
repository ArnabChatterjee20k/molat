// What Enter, Backspace, Delete, Tab and Shift-Tab do in lists and quotes, one row per position.
// The view maps each key to the command in KEY_COMMANDS (see keymap.ts and edit-context.ts), so a
// row here is the behaviour of that key. Where Google Docs and Word agree, the row follows them:
//  - Enter at the end of an item starts a new one; in an empty item it leaves the list (one level
//    up when nested); in the empty last block of a quote it leaves the quote.
//  - Backspace at the start of an item takes the bullet off first (the item leaves its list, or goes
//    one level up when nested); only then does the text join the block before.
//  - Delete at the end of a block pulls the next block's text in; what the next item held below it
//    (its sub-list) follows the text.
//  - A numbered list that a lifted item splits goes on counting after it.
//  - Tab nests an item under the item before it; Shift-Tab moves it up one level.
import { describe, expect, it } from "vitest";
import { canRunCommand, createEditor, createState, findBlockSuggestions, runCommand, withoutFormerPlaces } from "../src/index.ts";
import type { Actor, EditorState } from "../src/index.ts";
import { parse, render } from "./doc-text.ts";

const user: Actor = { kind: "user", id: "u1" };

const KEY_COMMANDS = {
  Enter: "splitBlock",
  Backspace: "deleteBackward",
  Delete: "deleteForward",
  Tab: "indent",
  "Shift-Tab": "outdent",
} as const;
type Key = keyof typeof KEY_COMMANDS;

/** One position: a name, the document with the caret, and the document after the key, or null when the key does nothing here. */
type Row = [name: string, before: string, after: string | null];

function stateOf(text: string): EditorState {
  const parsed = parse(text);
  return createState({ doc: parsed.doc, ...(parsed.selection ? { selection: parsed.selection } : {}) });
}

function conform(key: Key, rows: Row[]): void {
  const command = KEY_COMMANDS[key];
  describe(key, () => {
    for (const [name, before, after] of rows) {
      it(`${name}: ${before} → ${after ?? "nothing"}`, () => {
        const state = stateOf(before);
        const result = runCommand(state, command, undefined, user);
        if (after === null) {
          expect(result.ok ? "ok" : result.error.code).toBe("command_not_applicable");
          expect(canRunCommand(state, command, undefined, user)).toBe(false);
          return;
        }
        if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
        expect(render(result.value.state.doc, result.value.state.selection)).toBe(after);
        // One key press is one undo step.
        const undone = runCommand(result.value.state, "undo", undefined, user);
        if (!undone.ok) throw new Error(`undo: ${undone.error.code}: ${undone.error.message}`);
        expect(render(undone.value.state.doc)).toBe(render(state.doc));
      });
    }
  });
}

describe("lists and quotes: key behaviour", () => {
  conform("Enter", [
    ["end of an item starts a new item", "<ul><li><p>ab|</p></li></ul>", "<ul><li><p>ab</p></li><li><p>|</p></li></ul>"],
    ["middle of an item splits it", "<ul><li><p>a|b</p></li></ul>", "<ul><li><p>a</p></li><li><p>|b</p></li></ul>"],
    ["start of an item with text opens an empty item above", "<ul><li><p>|ab</p></li></ul>", "<ul><li><p></p></li><li><p>|ab</p></li></ul>"],
    ["a selection inside an item is replaced by the split", "<ul><li><p>a[b]c</p></li></ul>", "<ul><li><p>a</p></li><li><p>|c</p></li></ul>"],
    ["end of a numbered item starts a numbered item", "<ol><li><p>a|</p></li></ol>", "<ol><li><p>a</p></li><li><p>|</p></li></ol>"],
    ["end of a task item starts an unchecked task item", "<tl><ti checked=true><p>a|</p></ti></tl>", "<tl><ti checked=true><p>a</p></ti><ti><p>|</p></ti></tl>"],
    ["end of an item with a sub-list gives the sub-list to the new item", "<ul><li><p>a|</p><ul><li><p>b</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>|</p><ul><li><p>b</p></li></ul></li></ul>"],
    ["an empty only item leaves the list", "<ul><li><p>|</p></li></ul>", "<p>|</p>"],
    ["an empty first item leaves the list, the rest stays a list", "<ul><li><p>|</p></li><li><p>b</p></li></ul>", "<p>|</p><ul><li><p>b</p></li></ul>"],
    ["an empty middle item leaves the list and splits it", "<ul><li><p>a</p></li><li><p>|</p></li><li><p>c</p></li></ul>", "<ul><li><p>a</p></li></ul><p>|</p><ul><li><p>c</p></li></ul>"],
    ["an empty last item leaves the list", "<ul><li><p>a</p></li><li><p>|</p></li></ul>", "<ul><li><p>a</p></li></ul><p>|</p>"],
    ["an empty task item leaves the list", "<tl><ti><p>|</p></ti></tl>", "<p>|</p>"],
    ["an empty nested item goes up one level", "<ul><li><p>a</p><ul><li><p>|</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>|</p></li></ul>"],
    ["an empty nested item keeps the items after it below it", "<ul><li><p>a</p><ul><li><p>|</p></li><li><p>c</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>|</p><ul><li><p>c</p></li></ul></li></ul>"],
    ["an empty middle numbered item: the numbers after it go on", "<ol><li><p>a</p></li><li><p>|</p></li><li><p>c</p></li></ol>", "<ol><li><p>a</p></li></ol><p>|</p><ol start=2><li><p>c</p></li></ol>"],
    ["an empty middle numbered item in a list that starts at 3", "<ol start=3><li><p>a</p></li><li><p>|</p></li><li><p>c</p></li></ol>", "<ol start=3><li><p>a</p></li></ol><p>|</p><ol start=4><li><p>c</p></li></ol>"],
    ["an empty middle numbered item in a list that starts at 0: the tail says where it starts", "<ol start=0><li><p>a</p></li><li><p>|</p></li><li><p>c</p></li></ol>", "<ol start=0><li><p>a</p></li></ol><p>|</p><ol start=1><li><p>c</p></li></ol>"],
    ["an empty first numbered item leaves the others counting from the start", "<ol><li><p>|</p></li><li><p>b</p></li></ol>", "<p>|</p><ol><li><p>b</p></li></ol>"],

    ["middle of a paragraph in a quote splits it inside the quote", "<bq><p>ab|cd</p></bq>", "<bq><p>ab</p><p>|cd</p></bq>"],
    ["end of a paragraph in a quote starts a paragraph in the quote", "<bq><p>ab|</p></bq>", "<bq><p>ab</p><p>|</p></bq>"],
    ["end of a heading in a quote starts a paragraph in the quote", "<bq><h1>ab|</h1></bq>", "<bq><h1>ab</h1><p>|</p></bq>"],
    ["an empty last paragraph leaves the quote", "<bq><p>a</p><p>|</p></bq>", "<bq><p>a</p></bq><p>|</p>"],
    ["an empty only paragraph leaves the quote", "<bq><p>|</p></bq>", "<p>|</p>"],
    ["an empty first paragraph with more after it stays in the quote", "<bq><p>|</p><p>b</p></bq>", "<bq><p></p><p>|</p><p>b</p></bq>"],
    ["an empty paragraph in a quote in a quote leaves one level", "<bq><bq><p>|</p></bq></bq>", "<bq><p>|</p></bq>"],
    ["an empty paragraph in a quote in an item leaves the quote, not the list", "<ul><li><bq><p>|</p></bq></li></ul>", "<ul><li><p>|</p></li></ul>"],
  ]);

  conform("Backspace", [
    ["first item, alone: the bullet goes", "<ul><li><p>|a</p></li></ul>", "<p>|a</p>"],
    ["first item with more after it: the bullet goes", "<ul><li><p>|a</p></li><li><p>b</p></li></ul>", "<p>|a</p><ul><li><p>b</p></li></ul>"],
    ["a middle item leaves the list and splits it", "<ul><li><p>a</p></li><li><p>|b</p></li><li><p>c</p></li></ul>", "<ul><li><p>a</p></li></ul><p>|b</p><ul><li><p>c</p></li></ul>"],
    ["a last item leaves the list", "<ul><li><p>a</p></li><li><p>|b</p></li></ul>", "<ul><li><p>a</p></li></ul><p>|b</p>"],
    ["an empty last item leaves the list", "<ul><li><p>a</p></li><li><p>|</p></li></ul>", "<ul><li><p>a</p></li></ul><p>|</p>"],
    ["a task item: the checkbox goes", "<tl><ti><p>|a</p></ti></tl>", "<p>|a</p>"],
    ["a numbered item in the middle: the numbers after it go on", "<ol><li><p>a</p></li><li><p>|b</p></li><li><p>c</p></li></ol>", "<ol><li><p>a</p></li></ol><p>|b</p><ol start=2><li><p>c</p></li></ol>"],
    ["a nested first item goes up one level", "<ul><li><p>a</p><ul><li><p>|b</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>|b</p></li></ul>"],
    ["a nested later item goes up one level", "<ul><li><p>a</p><ul><li><p>b</p></li><li><p>|c</p></li></ul></li></ul>", "<ul><li><p>a</p><ul><li><p>b</p></li></ul></li><li><p>|c</p></li></ul>"],
    ["a nested item takes the items after it with it", "<ul><li><p>a</p><ul><li><p>|b</p></li><li><p>c</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>|b</p><ul><li><p>c</p></li></ul></li></ul>"],
    ["an item with a sub-list leaves the list with its sub-list", "<ul><li><p>a</p></li><li><p>|b</p><ul><li><p>c</p></li></ul></li></ul>", "<ul><li><p>a</p></li></ul><p>|b</p><ul><li><p>c</p></li></ul>"],
    ["the second paragraph of an item joins the first", "<ul><li><p>a</p><p>|b</p></li></ul>", "<ul><li><p>a|b</p></li></ul>"],
    ["an item in a quote leaves the list, not the quote", "<bq><ul><li><p>|a</p></li></ul></bq>", "<bq><p>|a</p></bq>"],
    ["a paragraph after a list joins the last item", "<ul><li><p>a</p></li></ul><p>|b</p>", "<ul><li><p>a|b</p></li></ul>"],
    ["an empty paragraph after a list joins the last item", "<ul><li><p>a</p></li></ul><p>|</p>", "<ul><li><p>a|</p></li></ul>"],
    ["a paragraph after nested lists joins the deepest last item", "<ul><li><p>a</p><ul><li><p>b</p></li></ul></li></ul><p>|c</p>", "<ul><li><p>a</p><ul><li><p>b|c</p></li></ul></li></ul>"],
    ["the start of the document does nothing", "<p>|a</p>", null],

    ["the first paragraph of a quote leaves it, the rest stays", "<bq><p>|a</p><p>b</p></bq>", "<p>|a</p><bq><p>b</p></bq>"],
    ["the only paragraph of a quote leaves it", "<bq><p>|a</p></bq>", "<p>|a</p>"],
    ["an empty first paragraph of a quote leaves it", "<bq><p>|</p><p>b</p></bq>", "<p>|</p><bq><p>b</p></bq>"],
    ["a later paragraph of a quote joins the one before", "<bq><p>a</p><p>|b</p></bq>", "<bq><p>a|b</p></bq>"],
    ["a quote in a quote leaves one level", "<bq><bq><p>|a</p></bq></bq>", "<bq><p>|a</p></bq>"],
    ["a paragraph after a quote joins its last paragraph", "<bq><p>a</p></bq><p>|b</p>", "<bq><p>a|b</p></bq>"],
    ["an empty paragraph after a quote joins its last paragraph", "<bq><p>a</p></bq><p>|</p>", "<bq><p>a|</p></bq>"],
  ]);

  conform("Delete", [
    ["end of an item joins the next item", "<ul><li><p>a|</p></li><li><p>b</p></li></ul>", "<ul><li><p>a|b</p></li></ul>"],
    ["end of an empty item joins the next item", "<ul><li><p>|</p></li><li><p>b</p></li></ul>", "<ul><li><p>|b</p></li></ul>"],
    ["end of the last item joins the paragraph after the list", "<ul><li><p>a|</p></li></ul><p>b</p>", "<ul><li><p>a|b</p></li></ul>"],
    ["end of an item joins the first item of its sub-list", "<ul><li><p>a|</p><ul><li><p>b</p></li></ul></li></ul>", "<ul><li><p>a|b</p></li></ul>"],
    ["the next item's sub-list follows its text", "<ul><li><p>a|</p></li><li><p>b</p><ul><li><p>c</p></li></ul></li></ul>", "<ul><li><p>a|b</p><ul><li><p>c</p></li></ul></li></ul>"],
    ["the end of a nested item joins the next outer item", "<ul><li><p>a</p><ul><li><p>b|</p></li></ul></li><li><p>c</p></li></ul>", "<ul><li><p>a</p><ul><li><p>b|c</p></li></ul></li></ul>"],
    ["end of the first paragraph of an item joins the second", "<ul><li><p>a|</p><p>b</p></li></ul>", "<ul><li><p>a|b</p></li></ul>"],
    ["the sub-list stays between the joined item and the item after it", "<ul><li><p>a|</p></li><li><p>b</p><ul><li><p>c</p></li></ul></li><li><p>d</p></li></ul>", "<ul><li><p>a|b</p><ul><li><p>c</p></li></ul></li><li><p>d</p></li></ul>"],
    ["a sub-list of the joined item's first sub-item takes the place of the emptied item", "<ul><li><p>a|</p><ul><li><p>b</p><ul><li><p>c</p></li></ul></li><li><p>d</p></li></ul></li></ul>", "<ul><li><p>a|b</p><ul><li><p>c</p></li><li><p>d</p></li></ul></li></ul>"],
    ["a sub-list of the next outer item keeps its depth after the joined text", "<ul><li><p>a</p><ul><li><p>b|</p></li></ul></li><li><p>c</p><ul><li><p>x</p></li></ul></li></ul>", "<ul><li><p>a</p><ul><li><p>b|c</p></li><li><p>x</p></li></ul></li></ul>"],
    ["a sub-list of the next outer item keeps its depth when the text joins two levels deeper", "<ul><li><p>a</p><ul><li><p>b</p><ul><li><p>c|</p></li></ul></li></ul></li><li><p>d</p><ul><li><p>x</p></li></ul></li></ul>", "<ul><li><p>a</p><ul><li><p>b</p><ul><li><p>c|d</p></li></ul></li><li><p>x</p></li></ul></li></ul>"],
    ["a task sub-list moved into a bulleted list becomes bulleted items", "<ul><li><p>a</p><ul><li><p>b|</p></li></ul></li><li><p>c</p><tl><ti checked=true><p>x</p></ti></tl></li></ul>", "<ul><li><p>a</p><ul><li><p>b|c</p></li><li><p>x</p></li></ul></li></ul>"],
    ["a bulleted sub-list moved into a task list becomes unchecked task items", "<tl><ti><p>a|</p><tl><ti checked=true><p>b</p><ul><li><p>c</p></li></ul></ti><ti><p>d</p></ti></tl></ti></tl>", "<tl><ti><p>a|b</p><tl><ti><p>c</p></ti><ti><p>d</p></ti></tl></ti></tl>"],
    ["a paragraph before a list takes the first item's text, and its sub-list takes the item's place", "<p>a|</p><ul><li><p>b</p><ul><li><p>c</p></li></ul></li></ul>", "<p>a|b</p><ul><li><p>c</p></li></ul>"],
    ["text in a quote in an item takes the next item's text, and its sub-list follows", "<ul><li><bq><p>a|</p></bq></li><li><p>b</p><ul><li><p>c</p></li></ul></li></ul>", "<ul><li><bq><p>a|b</p></bq><ul><li><p>c</p></li></ul></li></ul>"],
    ["a paragraph takes text from a quote that starts an item, and the item's sub-list takes its place", "<p>a|</p><ul><li><bq><p>b</p></bq><ul><li><p>c</p></li></ul></li></ul>", "<p>a|b</p><ul><li><p>c</p></li></ul>"],
    // Into the list right after (#653): the first item's sub-list keeps its depth, as within one list.
    ["the first item of the next list: its sub-list follows the joined text", "<ul><li><p>a</p></li><li><p>b|</p></li></ul><ol><li><p>c</p><ul><li><p>x</p></li></ul></li></ol>", "<ul><li><p>a</p></li><li><p>b|c</p><ul><li><p>x</p></li></ul></li></ul>"],
    ["the first item of the next list, joined into a nested item: its sub-items follow at their own level", "<ul><li><p>a</p><ul><li><p>b|</p></li></ul></li></ul><ol><li><p>c</p><ul><li><p>x</p></li></ul></li></ol>", "<ul><li><p>a</p><ul><li><p>b|c</p></li><li><p>x</p></li></ul></li></ul>"],
    ["the first item of the next list leaves the rest of that list", "<ul><li><p>b|</p></li></ul><ul><li><p>c</p><ul><li><p>x</p></li></ul></li><li><p>d</p></li></ul>", "<ul><li><p>b|c</p><ul><li><p>x</p></li></ul></li></ul><ul><li><p>d</p></li></ul>"],
    ["the end of the document does nothing", "<ul><li><p>a|</p></li></ul>", null],
    ["a paragraph before a list takes the first item's text", "<p>a|</p><ul><li><p>b</p></li><li><p>c</p></li></ul>", "<p>a|b</p><ul><li><p>c</p></li></ul>"],

    ["end of a quote's last paragraph joins the paragraph after", "<bq><p>a|</p></bq><p>b</p>", "<bq><p>a|b</p></bq>"],
    ["end of a quote's last paragraph joins the list after", "<bq><p>a|</p></bq><ul><li><p>b</p></li></ul>", "<bq><p>a|b</p></bq>"],
    ["end of a paragraph before a quote takes its first paragraph", "<p>a|</p><bq><p>b</p><p>c</p></bq>", "<p>a|b</p><bq><p>c</p></bq>"],
    ["end of a paragraph before a one-paragraph quote takes the quote", "<p>a|</p><bq><p>b</p></bq>", "<p>a|b</p>"],
    ["end of a quote paragraph joins the next one in the quote", "<bq><p>a|</p><p>b</p></bq>", "<bq><p>a|b</p></bq>"],
  ]);

  conform("Tab", [
    ["the second item nests under the first", "<ul><li><p>a</p></li><li><p>b|</p></li></ul>", "<ul><li><p>a</p><ul><li><p>b|</p></li></ul></li></ul>"],
    ["an item with a caret at its start nests too", "<ul><li><p>a</p></li><li><p>|b</p></li></ul>", "<ul><li><p>a</p><ul><li><p>|b</p></li></ul></li></ul>"],
    ["the items after it stay where they are", "<ul><li><p>a</p></li><li><p>b|</p></li><li><p>c</p></li></ul>", "<ul><li><p>a</p><ul><li><p>b|</p></li></ul></li><li><p>c</p></li></ul>"],
    ["it joins the sub-list the item before already has", "<ul><li><p>a</p><ul><li><p>b</p></li></ul></li><li><p>c|</p></li></ul>", "<ul><li><p>a</p><ul><li><p>b</p></li><li><p>c|</p></li></ul></li></ul>"],
    ["its own sub-list goes with it", "<ul><li><p>a</p></li><li><p>b|</p><ul><li><p>c</p></li></ul></li></ul>", "<ul><li><p>a</p><ul><li><p>b|</p><ul><li><p>c</p></li></ul></li></ul></li></ul>"],
    ["a numbered item nests in a numbered list", "<ol><li><p>a</p></li><li><p>b|</p></li></ol>", "<ol><li><p>a</p><ol><li><p>b|</p></li></ol></li></ol>"],
    ["a task item nests in a task list", "<tl><ti><p>a</p></ti><ti><p>b|</p></ti></tl>", "<tl><ti><p>a</p><tl><ti><p>b|</p></ti></tl></ti></tl>"],
    ["the first item cannot nest", "<ul><li><p>a|</p></li><li><p>b</p></li></ul>", null],
    ["a paragraph outside a list does nothing", "<p>a|</p>", null],
    ["a paragraph in a quote does nothing", "<bq><p>a|</p></bq>", null],
  ]);

  conform("Shift-Tab", [
    ["an only item leaves the list", "<ul><li><p>a|</p></li></ul>", "<p>a|</p>"],
    ["a first item leaves the list, the rest stays", "<ul><li><p>a|</p></li><li><p>b</p></li></ul>", "<p>a|</p><ul><li><p>b</p></li></ul>"],
    ["a middle item leaves the list and splits it", "<ul><li><p>a</p></li><li><p>b|</p></li><li><p>c</p></li></ul>", "<ul><li><p>a</p></li></ul><p>b|</p><ul><li><p>c</p></li></ul>"],
    ["an item leaves the list with its sub-list", "<ul><li><p>a</p></li><li><p>b|</p><ul><li><p>c</p></li></ul></li></ul>", "<ul><li><p>a</p></li></ul><p>b|</p><ul><li><p>c</p></li></ul>"],
    ["a numbered item in the middle: the numbers after it go on", "<ol><li><p>a</p></li><li><p>b|</p></li><li><p>c</p></li></ol>", "<ol><li><p>a</p></li></ol><p>b|</p><ol start=2><li><p>c</p></li></ol>"],
    ["a nested item goes up one level", "<ul><li><p>a</p><ul><li><p>b|</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>b|</p></li></ul>"],
    ["a nested item takes the items after it below it", "<ul><li><p>a</p><ul><li><p>b|</p></li><li><p>c</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>b|</p><ul><li><p>c</p></li></ul></li></ul>"],
    ["a doubly nested item goes up one level only", "<ul><li><p>a</p><ul><li><p>b</p><ul><li><p>c|</p></li></ul></li></ul></li></ul>", "<ul><li><p>a</p><ul><li><p>b</p></li><li><p>c|</p></li></ul></li></ul>"],
    ["the items after it start a new numbered list at 1", "<ol><li><p>a</p><ol start=5><li><p>b|</p></li><li><p>c</p></li></ol></li></ol>", "<ol><li><p>a</p></li><li><p>b|</p><ol><li><p>c</p></li></ol></li></ol>"],
    ["an item in a quote leaves the list, not the quote", "<bq><ul><li><p>a|</p></li></ul></bq>", "<bq><p>a|</p></bq>"],
    ["a paragraph outside a list does nothing", "<p>a|</p>", null],
    ["a paragraph in a quote does nothing", "<bq><p>a|</p></bq>", null],
  ]);

  conform("Tab", [
    ["a selection over two items nests both", "<ul><li><p>a</p></li><li><p>b[</p></li><li><p>c]</p></li></ul>", "<ul><li><p>a</p><ul><li><p>b[</p></li><li><p>c]</p></li></ul></li></ul>"],
    ["a selection that starts in the first item nests the others", "<ul><li><p>a[</p></li><li><p>b]</p></li><li><p>c</p></li></ul>", "<ul><li><p>a[</p><ul><li><p>b]</p></li></ul></li><li><p>c</p></li></ul>"],
    ["each selected item takes its own sub-list along", "<ul><li><p>a</p></li><li><p>b[</p><ul><li><p>n</p></li></ul></li><li><p>c]</p></li></ul>", "<ul><li><p>a</p><ul><li><p>b[</p><ul><li><p>n</p></li></ul></li><li><p>c]</p></li></ul></li></ul>"],
    ["a selected item inside a selected item moves with it, once", "<ul><li><p>a</p></li><li><p>b[</p><ul><li><p>n]</p></li></ul></li></ul>", "<ul><li><p>a</p><ul><li><p>b[</p><ul><li><p>n]</p></li></ul></li></ul></li></ul>"],
  ]);

  conform("Shift-Tab", [
    ["a selection over two top-level items moves both out", "<ul><li><p>a</p></li><li><p>b[</p></li><li><p>c]</p></li><li><p>d</p></li></ul>", "<ul><li><p>a</p></li></ul><p>b[</p><p>c]</p><ul><li><p>d</p></li></ul>"],
    ["a selection over two numbered items: the numbers after them go on", "<ol><li><p>a</p></li><li><p>b[</p></li><li><p>c]</p></li><li><p>d</p></li></ol>", "<ol><li><p>a</p></li></ol><p>b[</p><p>c]</p><ol start=2><li><p>d</p></li></ol>"],
    ["a selection over two nested items moves both up one level", "<ul><li><p>a</p><ul><li><p>b[</p></li><li><p>c]</p></li><li><p>d</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>b[</p></li><li><p>c]</p><ul><li><p>d</p></li></ul></li></ul>"],
    ["a selection from the first nested item moves the items up, the rest below the last", "<ul><li><p>a</p><ol start=3><li><p>[b</p></li><li><p>c]</p></li><li><p>d</p></li></ol></li></ul>", "<ul><li><p>a</p></li><li><p>[b</p></li><li><p>c]</p><ol><li><p>d</p></li></ol></li></ul>"],
    ["a selection from the first item leaves the rest a list", "<ol start=3><li><p>[a</p></li><li><p>b]</p></li><li><p>c</p></li></ol>", "<p>[a</p><p>b]</p><ol start=3><li><p>c</p></li></ol>"],
    ["a selection over the last items keeps the items before a list", "<ul><li><p>a</p></li><li><p>b</p></li><li><p>[c</p></li><li><p>d]</p></li></ul>", "<ul><li><p>a</p></li><li><p>b</p></li></ul><p>[c</p><p>d]</p>"],
    ["a selection over every item takes the list away", "<ul><li><p>[a</p></li><li><p>b]</p><ul><li><p>c</p></li></ul></li></ul>", "<p>[a</p><p>b]</p><ul><li><p>c</p></li></ul>"],
    ["a selection over a short head and a long tail: the numbers after go on", "<ol><li><p>a</p></li><li><p>[b</p></li><li><p>c]</p></li><li><p>d</p></li><li><p>e</p></li></ol>", "<ol><li><p>a</p></li></ol><p>[b</p><p>c]</p><ol start=2><li><p>d</p></li><li><p>e</p></li></ol>"],
  ]);

  it("Enter in the empty last block of a quote, while suggesting, leaves the quote as in a direct edit (#543)", () => {
    const { doc, selection } = parse("<bq><p>a</p><p>|</p></bq>");
    const editor = createEditor({ doc, ...(selection ? { selection } : {}), actor: user, now: () => 0 });
    const suggesting = editor.run("setSuggesting", { on: true });
    expect(suggesting.ok).toBe(true);
    const result = editor.run("splitBlock");
    expect(result.ok ? "ok" : result.error.code).toBe("ok");
    expect(withoutFormerPlaces(editor.doc).blocks.map((block) => block.type)).toEqual(["blockquote", "paragraph"]);
    expect(findBlockSuggestions(editor.doc).map((found) => found.kind)).toEqual(["remove", "move"]);
  });
});
