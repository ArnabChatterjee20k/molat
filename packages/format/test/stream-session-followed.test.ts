// Someone takes away or changes the block an answer is being written in, or after: the answer goes on there.
import { contentText, createEditor, defaultSchema, findBlock, findBlockSuggestions, textBlocks, validateDoc } from "@molat/engine";
import type { Actor, Block, Editor, Operation } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { startStreamSession, type StreamSession } from "../src/index.ts";

const you: Actor = { kind: "user", id: "you" };
const agent: Actor = { kind: "agent", id: "writer" };
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const modes = { "the agent's own": { actor: agent }, suggested: { asSuggestion: { author: agent } }, "the person's own": {} } as const;
type Mode = keyof typeof modes;

function started(mode: Mode, after = "title"): { editor: Editor; session: StreamSession } {
  const editor = createEditor({ doc: { blocks: [paragraph("title", "Title"), paragraph("notes", "Notes")] }, actor: you });
  const session = startStreamSession({ controller: editor, schema: editor.schema.spec, at: { after }, ...modes[mode] });
  if (!session.ok) throw new Error(session.error.message);
  return { editor, session: session.value };
}

function push(session: StreamSession, text: string): void {
  const pushed = session.push(text);
  if (!pushed.ok) throw new Error(pushed.error.message);
}

const isCancelled = (session: StreamSession): boolean => session.state === "cancelled";
const linesOf = (editor: Editor): string[] => [...textBlocks(editor.doc)].map((block) => contentText(block.content!));
const blockWith = (editor: Editor, text: string): Block => [...textBlocks(editor.doc)].find((block) => contentText(block.content!) === text)!;

/** Puts the caret before (or after) the line with this text. */
function caret(editor: Editor, text: string, isAtEnd = false): void {
  const point = { blockId: blockWith(editor, text).id, offset: isAtEnd ? text.length : 0 };
  expect(editor.apply({ ops: [], actor: you, selectionAfter: { kind: "text", anchor: point, head: point } }).ok).toBe(true);
}

function run(editor: Editor, ...command: Parameters<Editor["run"]>): void {
  const done = editor.run(...command);
  if (!done.ok) throw new Error(`${command[0]}: ${done.error.message}`);
}

function apply(editor: Editor, ...ops: Operation[]): void {
  const applied = editor.apply({ ops, actor: you });
  if (!applied.ok) throw new Error(applied.error.message);
}

/** The document as an outline: `list[item[one]]`, with the types shortened. */
function outline(editor: Editor): string {
  const names: Record<string, string> = { paragraph: "", bullet_list: "ul", ordered_list: "ol", task_list: "tl", list_item: "", task_item: "", blockquote: "quote" };
  const write = (blocks: readonly Block[]): string => blocks.map((block) => (block.content ? `${names[block.type] ?? block.type}${names[block.type] === "" ? "" : ":"}${contentText(block.content)}` : names[block.type] === "" ? write(block.children ?? []) : `${names[block.type] ?? block.type}(${write(block.children ?? [])})`)).join(" | ");
  return write(editor.doc.blocks);
}

function finish(editor: Editor, session: StreamSession): string {
  const finished = session.finish();
  if (!finished.ok) throw new Error(finished.error.message);
  expect(session.state).toBe("finished");
  const valid = validateDoc(editor.doc, defaultSchema);
  if (!valid.ok) throw new Error(valid.error.message);
  return outline(editor);
}

const remove = (editor: Editor, index: number): void => apply(editor, { type: "remove_block", blockId: editor.doc.blocks[index]!.id });

/** What has arrived, what someone does then, what arrives after, and the document at the end. */
// The reader gives an item once the line of the next one is whole.
const cases: [name: string, before: string, edit: (editor: Editor) => void, after: string, expected: string][] = [
  ["Backspace at the start of a one-item list", "- one\n\nMore.\n", (e) => (caret(e, "one"), run(e, "deleteBackward")), "\nEnd.\n", "Title | one | More. | End. | Notes"],
  ["the same while the list goes on", "- one\n- two\n", (e) => (caret(e, "one"), run(e, "deleteBackward")), "- three\n\nEnd.\n", "Title | one | ul(two | three) | End. | Notes"],
  ["the same with numbers, and a check box later", "1. one\n2. two\n", (e) => (caret(e, "one"), run(e, "deleteBackward")), "3. [x] three\n\nEnd.\n", "Title | one | tl(two | three) | End. | Notes"],
  ["the last item taken out", "- one\n- two\n- three\n", (e) => (caret(e, "two"), run(e, "outdent")), "\nEnd.\n", "Title | ul(one) | two | ul(three) | End. | Notes"],
  ["an item in between taken out", "- one\n- two\n- three\n- four\n", (e) => (caret(e, "two"), run(e, "outdent")), "\nEnd.\n", "Title | ul(one) | two | ul(three | four) | End. | Notes"],
  ["Backspace at the start of the last item", "- one\n- two\n- three\n", (e) => (caret(e, "two"), run(e, "deleteBackward")), "\nEnd.\n", "Title | ul(one) | two | ul(three) | End. | Notes"],
  ["the last item indented", "- one\n- two\n- three\n", (e) => (caret(e, "two"), run(e, "indent")), "\nEnd.\n", "Title | ul(one | ul(two) | three) | End. | Notes"],
  ["the list put in a quote", "- one\n- two\n", (e) => (caret(e, "one"), run(e, "toggleContainer", { type: "blockquote" })), "\nEnd.\n", "Title | ul(quote(one) | two) | End. | Notes"],
  ["the list deleted", "One.\n\n- one\n- two\n", (e) => remove(e, 2), "\nEnd.\n", "Title | One. | ul(two) | End. | Notes"],
  ["Enter in an empty quote", "One.\n\n>\n\n", (e) => (caret(e, ""), run(e, "splitBlock")), "End.\n", "Title | One. |  | End. | Notes"],
  ["Backspace at the start of a quote", "> one\n\n", (e) => (caret(e, "one"), run(e, "deleteBackward")), "End.\n", "Title | one | End. | Notes"],
  ["Enter twice at the end of a quote, for a line of their own", "> one\n\n", (e) => (caret(e, "one", true), run(e, "splitBlock"), run(e, "splitBlock")), "End.\n", "Title | quote(one) | End. |  | Notes"],
  ["a line taken out of the middle of a quote", "> one\n>\n> two\n>\n> three\n\n", (e) => (caret(e, "two"), run(e, "toggleContainer", { type: "blockquote" })), "End.\n", "Title | quote(one) | two | quote(three) | End. | Notes"],
  ["a quote deleted", "One.\n\n> one\n\n", (e) => remove(e, 2), "End.\n", "Title | One. | End. | Notes"],
  ["the last line deleted", "One.\n\nTwo.\n\n", (e) => remove(e, 2), "End.\n", "Title | One. | End. | Notes"],
  ["everything so far deleted, and the line the answer started after", "One.\n\nTwo.\n\n", (e) => (remove(e, 2), remove(e, 1), remove(e, 0)), "End.\n", "End. | Notes"],
  ["the line it is to start after deleted", "One", (e) => remove(e, 0), ".\n\nEnd.\n", "One. | End. | Notes"],
  ["the last line joined to the one before", "One.\n\nTwo.\n\n", (e) => (caret(e, "Two."), run(e, "deleteBackward")), "End.\n", "Title | One.Two. | End. | Notes"],
  ["the notes joined to the last line", "One.\n\n", (e) => (caret(e, "Notes"), run(e, "deleteBackward")), "End.\n", "Title | One.Notes | End."],
  ["the last line cut in two", "One two.\n\n", (e) => { const id = blockWith(e, "One two.").id; const at = { blockId: id, offset: 3 }; e.apply({ ops: [], actor: you, selectionAfter: { kind: "text", anchor: at, head: at } }); run(e, "splitBlock"); }, "End.\n", "Title | One |  two. | End. | Notes"],
  ["the last line turned into a heading", "One.\n\n", (e) => (caret(e, "One."), run(e, "setBlockType", { type: "heading", attrs: { level: 2 } })), "End.\n", "Title | heading:One. | End. | Notes"],
  ["the last line turned into a list", "One.\n\n", (e) => (caret(e, "One."), run(e, "toggleList", { type: "bullet_list" })), "- two\n\nEnd.\n", "Title | ul(One.) | ul(two) | End. | Notes"],
  ["the last line dragged to the end", "One.\n\n", (e) => apply(e, { type: "move_block", blockId: blockWith(e, "One.").id, parentId: null, index: 2 }), "End.\n", "Title | Notes | One. | End."],
  ["the only line of a quote dragged up", "One.\n\n> two\n\n", (e) => apply(e, { type: "move_block", blockId: blockWith(e, "two").id, parentId: null, index: 1 }, { type: "remove_block", blockId: e.doc.blocks[2]!.id }), "End.\n", "Title | two | End. | One. | Notes"],
  ["a table deleted", "One.\n\n| a |\n|---|\n| b |\n\n", (e) => remove(e, 2), "End.\n", "Title | One. | End. | Notes"],
];

describe.each(Object.keys(modes) as Mode[])("an answer that is %s goes on after", (mode) => {
  test.each(cases)("%s", (name, before, edit, after, expected) => {
    // Without anything left of it, a suggested answer was rejected.
    if (mode === "suggested" && name.startsWith("everything")) return;
    for (const size of [after.length, 1]) {
      const { editor, session } = started(mode);
      push(session, before);
      edit(editor);
      for (let from = 0; from < after.length; from += size) push(session, after.slice(from, from + size));
      expect(finish(editor, session)).toBe(expected);
    }
  });

  test("someone undoes such an edit, and redoes it", () => {
    for (const times of [1, 2]) {
      const { editor, session } = started(mode);
      push(session, "- one\n- two\n");
      caret(editor, "one");
      run(editor, "deleteBackward");
      run(editor, "undo");
      if (times === 2) run(editor, "redo");
      push(session, "\nEnd.\n");
      expect(finish(editor, session)).toBe(times === 1 ? "Title | ul(one | two) | End. | Notes" : "Title | one | ul(two) | End. | Notes");
    }
  });
});

test("an answer goes on where it was after an undo took all of it out, and after it when a redo puts it back", () => {
  for (const isPutBack of [false, true]) {
    const { editor, session } = started("the person's own");
    push(session, "One.\n\nTwo.\n\n");
    run(editor, "undo");
    if (isPutBack) run(editor, "redo");
    push(session, "End.\n");
    expect(finish(editor, session)).toBe(isPutBack ? "Title | One. | Two. | End. | Notes" : "Title | End. | Notes");
  }
});

test("an answer goes on when an edit is made in reply to its own", () => {
  for (const mode of Object.keys(modes) as Mode[]) {
    const { editor, session } = started(mode);
    push(session, "One.\n\nSee [a][1].\n\n");
    let isDone = false;
    editor.subscribe(({ docChanged }) => {
      if (!docChanged || isDone) return;
      isDone = true;
      remove(editor, 2);
    });
    push(session, "[1]: https://example.com/a\n\n");
    push(session, "End.\n");
    expect(isDone).toBe(true);
    expect(finish(editor, session)).toBe("Title | One. | End. | Notes");
  }
});

test("a suggested answer is still a suggestion after someone took its first line out of the list, and can be rejected", () => {
  const { editor, session } = started("suggested");
  push(session, "- one\n- two\n");
  caret(editor, "one");
  run(editor, "deleteBackward");
  push(session, "- three\n- four\n");
  const list = editor.doc.blocks[2]!;
  expect(list.suggestion).toBeDefined();
  run(editor, "rejectSuggestion", { suggestion: list.suggestion!.suggestion });
  push(session, "\nEnd.\n");
  expect(session.state).toBe("cancelled");
  expect(linesOf(editor)).not.toContain("three");
  expect(linesOf(editor)).not.toContain("four");
});

const pieces = ["w w.\n\n", "- w\n", "- w\n- w\n", "  - w\n", "1. w\n2. w\n", "- [ ] w\n", "> w\n\n", "> w\n>\n> - w\n>\n> w\n\n", "# w\n", "| w | w |\n|---|---|\n| w | w |\n\n", "```\nw\n```\n", "\nw\n\n"];
const edits = ["deleteBackward", "deleteForward", "splitBlock", "type", "indent", "outdent", "bullet_list", "ordered_list", "task_list", "blockquote", "heading", "code_block", "undo", "redo", "remove", "move", "accept", "reject", "suggesting"] as const;

describe("while people edit at random", () => {
  test.each(Object.keys(modes) as Mode[])("an answer that is %s arrives to its end, once, in a valid document", (mode) => {
    const step = fc.record({ piece: fc.constantFrom(...pieces), edits: fc.array(fc.record({ edit: fc.constantFrom(...edits), at: fc.nat(), offset: fc.nat(), to: fc.nat() }), { maxLength: 3 }) });
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 7 }), fc.boolean(), (steps, isInHalves) => {
        const { editor, session } = started(mode);
        let count = 0;
        const seen = new Set<string>();
        const typed: string[] = [];
        for (const { piece, edits: made } of steps) {
          // Words nobody else writes, so each can be found again.
          const text = piece.replace(/w/g, () => `<${++count}>`.replace("<", "a").replace(">", "z"));
          const half = isInHalves ? Math.ceil(text.length / 2) : text.length;
          for (const part of [text.slice(0, half), text.slice(half)]) {
            const known = new Set(linesOf(editor).join("\n").match(/a\d+z/g) ?? []);
            push(session, part);
            // What was there before still is, and in the state everyone expects.
            const now = new Set(linesOf(editor).join("\n").match(/a\d+z/g) ?? []);
            for (const word of known) expect(now).toContain(word);
            for (const word of now) seen.add(word);
            if (session.state !== "streaming") return;
          }
          for (const { edit, at, offset, to } of made) {
            const lines = [...textBlocks(editor.doc)];
            const block = lines[at % Math.max(1, lines.length)];
            if (!block) continue;
            const point = { blockId: block.id, offset: [0, contentText(block.content!).length][offset % 2]! };
            editor.apply({ ops: [], actor: you, selectionAfter: { kind: "text", anchor: point, head: point } });
            const top = editor.doc.blocks[at % editor.doc.blocks.length]!;
            if (edit === "type") {
              const word = `y${typed.length}y`;
              if (editor.run("insertText", { text: word }).ok) typed.push(word);
            } else if (edit === "remove") {
              if (editor.doc.blocks.length > 1) editor.apply({ ops: [{ type: "remove_block", blockId: top.id }], actor: you });
            } else if (edit === "move") editor.apply({ ops: [{ type: "move_block", blockId: top.id, parentId: null, index: to % editor.doc.blocks.length }], actor: you });
            else if (edit === "bullet_list" || edit === "ordered_list" || edit === "task_list") editor.run("toggleList", { type: edit });
            else if (edit === "accept" || edit === "reject") {
              const suggestion = findBlockSuggestions(editor.doc)[0]?.suggestion;
              if (suggestion !== undefined) editor.run(edit === "accept" ? "acceptSuggestion" : "rejectSuggestion", { suggestion });
            } else if (edit === "suggesting") editor.run("setSuggesting", { on: at % 2 === 0 });
            else if (edit === "blockquote") editor.run("toggleContainer", { type: edit });
            else if (edit === "heading" || edit === "code_block") editor.run("setBlockType", { type: edit, ...(edit === "heading" ? { attrs: { level: 1 } } : {}) });
            else editor.run(edit);
          }
        }
        push(session, "\n\nThe end.\n");
        if (isCancelled(session)) return;
        const finished = session.finish();
        if (!finished.ok) throw new Error(finished.error.message);
        if (session.state === "cancelled") return;
        const text = linesOf(editor).join("\n");
        expect(text.split("The end.")).toHaveLength(2);
        // Nothing of the answer was passed over.
        for (const word of text.match(/a\d+z/g) ?? []) seen.add(word);
        expect(seen.size).toBe(count);
        for (const word of text.match(/a\d+z/g) ?? []) expect(text.split(word)).toHaveLength(2);
        const valid = validateDoc(editor.doc, defaultSchema);
        if (!valid.ok) throw new Error(valid.error.message);
        expect(new Set([...textBlocks(editor.doc)].map(({ id }) => findBlock(editor.doc, id)?.id)).size).toBe([...textBlocks(editor.doc)].length);
      }),
      { numRuns: propertyRuns() },
    );
  });
});

test("following edits takes time linear in the document and the answer", () => {
  const { ms } = timeFastest(() => {
    const { editor, session } = started("the agent's own");
    for (let i = 0; i < 1_500; i++) {
      push(session, `Line ${i}.\n\n`);
      if (i % 3 === 0) apply(editor, { type: "remove_block", blockId: editor.doc.blocks.at(-2)!.id });
    }
  });
  expect(ms).toBeLessThan(timeBudgetMs());
});
