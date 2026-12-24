import { contentText, createEditor, defaultSchema, findBlock, textBlocks, validateDoc } from "@molat/engine";
import type { Actor, Block, Editor, Operation } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { startStreamSession, type StreamSession } from "../src/index.ts";

const you: Actor = { kind: "user", id: "you" };
const other: Actor = { kind: "user", id: "other" };
const agent: Actor = { kind: "agent", id: "writer" };
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const typed = (blockId: string, offset: number, text: string): Operation => ({ type: "insert_inline", blockId, offset, inlines: [{ text }] });
const textsIn = (editor: Editor): string[] => [...textBlocks(editor.doc)].map((block) => contentText(block.content!));

// Written directly by the agent, as a suggestion by it, or as the person themselves.
const modes = { "the agent's own": { actor: agent }, suggested: { asSuggestion: { author: agent } }, "the person's own": {} } as const;
type Mode = keyof typeof modes;
const modeNames = Object.keys(modes) as Mode[];

function started(mode: Mode, blocks: Block[] = [paragraph("title", "Title"), paragraph("notes", "Notes")]): { editor: Editor; session: StreamSession } {
  const editor = createEditor({ doc: { blocks }, actor: you });
  const session = startStreamSession({ controller: editor, schema: editor.schema.spec, at: { after: blocks[0]!.id }, ...modes[mode] });
  if (!session.ok) throw new Error(session.error.message);
  return { editor, session: session.value };
}

function apply(editor: Editor, ops: Operation[], actor: Actor = you): void {
  const applied = editor.apply({ ops, actor });
  if (!applied.ok) throw new Error(applied.error.message);
}

function cancel(editor: Editor, session: StreamSession): void {
  expect(session.cancel().ok).toBe(true);
  expect(session.state).toBe("cancelled");
  const valid = validateDoc(editor.doc, defaultSchema);
  if (!valid.ok) throw new Error(valid.error.message);
}

describe.each(modeNames)("cancel of an answer that is %s keeps what someone changed", (mode) => {
  test("words typed in a finished paragraph stay with it, and the rest of the answer goes", () => {
    const { editor, session } = started(mode);
    session.push("One\n\nTwo\n\n");
    const [one] = session.blockIds;
    const point = { blockId: one!, offset: 0 };
    editor.apply({ ops: [], actor: you, selectionAfter: { kind: "text", anchor: point, head: point } });
    expect(editor.run("insertText", { text: "Zebra mine " }).ok).toBe(true);
    session.push("Three\n\nFour");
    cancel(editor, session);
    expect(textsIn(editor)).toEqual(["Title", "Zebra mine One", "Notes"]);
    expect(session.keptBlockIds).toEqual([one]);
    expect(session.blockIds).toEqual([]);
  });

  test("so does what another person typed over sync, and what they typed after a failure", () => {
    for (const isFailed of [false, true]) {
      const { editor, session } = started(mode);
      session.push("One\n\nTwo\n\n");
      if (isFailed) expect(session.push("> ".repeat(2_000) + "x\n\nThree\n\n").ok).toBe(false);
      const [, two] = session.blockIds;
      const received = editor.applyRemote({ ops: [typed(two!, 3, " theirs")], actor: other });
      expect(received.ok).toBe(true);
      cancel(editor, session);
      expect(textsIn(editor)).toEqual(["Title", "Two theirs", "Notes"]);
    }
  });

  const changes: [string, (editor: Editor, ids: readonly string[]) => Operation[], string[]][] = [
    ["bold", (_editor, [one]) => [{ type: "add_mark", blockId: one!, from: 0, to: 3, mark: { type: "bold" } }], ["Title", "One", "Notes"]],
    ["a comment", (_editor, [one]) => [{ type: "add_mark", blockId: one!, from: 0, to: 3, mark: { type: "comment", attrs: { thread: "t1" } } }], ["Title", "One", "Notes"]],
    ["another type", (_editor, [one]) => [{ type: "set_block", blockId: one!, blockType: "heading", attrs: { level: 2 } }], ["Title", "One", "Notes"]],
    ["a picture in the list", (_editor, [, , list]) => [{ type: "insert_block", parentId: list!, index: 1, block: { id: "own", type: "list_item", children: [{ id: "pic", type: "image", attrs: { src: "https://example.com/a.png", alt: "" } }] } }], ["Title", "a", "b", "Notes"]],
    ["a word in one item", (editor) => [typed([...textBlocks(editor.doc)][3]!.id, 1, "!")], ["Title", "a!", "b", "Notes"]],
    ["moving it below their own", (editor, [one]) => [{ type: "move_block", blockId: one!, parentId: null, index: editor.doc.blocks.length - 1 }], ["Title", "Notes", "One"]],
    ["swapping two", (_editor, [, two]) => [{ type: "move_block", blockId: two!, parentId: null, index: 1 }], ["Title", "Two", "Notes"]],
    ["joining their own to it", (_editor, ids) => [{ type: "move_block", blockId: "notes", parentId: null, index: 2 }, { type: "merge_block", blockId: "notes", intoBlockId: ids[0]! }], ["Title", "OneNotes"]],
    ["joining it to their own", (_editor, [one]) => [{ type: "merge_block", blockId: one!, intoBlockId: "title" }], ["TitleOne", "Notes"]],
    ["splitting it", (_editor, [one]) => [{ type: "split_block", blockId: one!, offset: 1, newBlockId: "rest" }], ["Title", "O", "ne", "Notes"]],
    ["putting it in a quote", (_editor, [one]) => [{ type: "insert_block", parentId: null, index: 1, block: { id: "quote", type: "blockquote", children: [paragraph("in", "In")] } }, { type: "move_block", blockId: one!, parentId: "quote", index: 1 }], ["Title", "In", "One", "Notes"]],
  ];
  test.each(changes)("after %s", (_name, opsOf, texts) => {
    const { editor, session } = started(mode);
    session.push("One\n\nTwo\n\n- a\n- b\n\nLast\n\n");
    apply(editor, opsOf(editor, session.blockIds));
    const changed = editor.doc;
    cancel(editor, session);
    expect(textsIn(editor)).toEqual(texts);
    // What stays is as it was.
    for (const id of session.keptBlockIds) expect(findBlock(editor.doc, id)).toEqual(findBlock(changed, id));
  });

  test("a list someone changed stays whole as it grows, also when it becomes a task list", () => {
    for (const items of ["- c\n- d\n", "- [x] c\n- d\n"]) {
      const { editor, session } = started(mode);
      session.push("Before\n\n- a\n- b\n");
      session.push(items);
      const before = editor.doc.blocks.length;
      // Nobody touched it: it goes.
      const untouched = started(mode);
      untouched.session.push("Before\n\n- a\n- b\n");
      untouched.session.push(items);
      cancel(untouched.editor, untouched.session);
      expect(textsIn(untouched.editor)).toEqual(["Title", "Notes"]);
      expect(untouched.session.keptBlockIds).toEqual([]);

      const list = editor.doc.blocks[before - 2]!;
      const first = [...textBlocks({ blocks: [list] })][0]!;
      apply(editor, [typed(first.id, 0, "my ")]);
      session.push("- e\n- f\n");
      cancel(editor, session);
      expect(textsIn(editor)).toEqual(["Title", "my a", "b", "c", "d", "e", "Notes"]);
    }
  });

  test("what someone changed and took back goes with the rest", () => {
    const { editor, session } = started(mode);
    session.push("One\n\nTwo\n\n");
    const [one, two] = session.blockIds;
    for (const op of [typed(one!, 0, "my "), { type: "move_block", blockId: two!, parentId: null, index: 1 } as const]) {
      apply(editor, [op]);
      expect(editor.run("undo").ok).toBe(true);
    }
    cancel(editor, session);
    expect(textsIn(editor)).toEqual(["Title", "Notes"]);
  });

  test("one undo after it takes back one edit and leaves no half of a block", () => {
    const { editor, session } = started(mode);
    session.push("One\n\nTwo\n\nThree\n\n");
    const [one] = session.blockIds;
    apply(editor, [typed(one!, 3, " mine")]);
    const before = editor.doc;
    cancel(editor, session);
    editor.run("undo");
    // The person's own answer comes back whole; the agent's stays out, and only the person's own edit is taken back.
    if (mode === "the person's own") expect(editor.doc).toEqual(before);
    else {
      expect(textsIn(editor)).toEqual(["Title", "One", "Notes"]);
      editor.run("redo");
      expect(textsIn(editor)).toEqual(["Title", "One mine", "Notes"]);
    }
  });
});

test("an answer the person took back and brought again goes when it is cancelled", () => {
  const { editor, session } = started("the person's own");
  session.push("One\n\nTwo\n\n");
  editor.run("undo");
  editor.run("redo");
  cancel(editor, session);
  expect(textsIn(editor)).toEqual(["Title", "Notes"]);
});

describe("someone answers a suggestion while it is written", () => {
  const idOf = (editor: Editor): string => /"suggestion":"(s[^"]+)"/.exec(JSON.stringify(editor.doc))![1]!;

  test.each([["paragraphs", "One\n\nTwo\n\nThr", 1, ["Title", "my ", "Notes"]], ["a list", "- a\n- b\n- c", 1, ["Title", "my ", "Notes"]]] as const)("rejecting %s keeps the words typed in it and ends the stream quietly", (_name, text, at, texts) => {
    for (const rest of ["\n\nFour\n\n", null]) {
      const { editor, session } = started("suggested");
      session.push(text);
      apply(editor, [typed([...textBlocks(editor.doc)][at]!.id, 0, "my ")]);
      expect(editor.run("rejectSuggestion", { suggestion: idOf(editor) }).ok).toBe(true);
      expect((rest === null ? session.finish() : session.push(rest)).ok).toBe(true);
      expect(session).toMatchObject({ state: "cancelled", error: undefined });
      expect(session.keptBlockIds).toHaveLength(1);
      expect(textsIn(editor)).toEqual(texts);
    }
  });

  test("a reject that is undone lets the stream go on", () => {
    const { editor, session } = started("suggested");
    session.push("One\n\nTwo\n\n");
    apply(editor, [typed(session.blockIds[0]!, 0, "my ")]);
    editor.run("rejectSuggestion", { suggestion: idOf(editor) });
    editor.run("undo");
    session.push("Three\n\n");
    expect(session.state).toBe("streaming");
    expect(textsIn(editor)).toEqual(["Title", "my One", "Two", "Three", "Notes"]);
  });

  test("what they accepted stays when the rest is cancelled, and deleting from it doesn't end the stream", () => {
    const { editor, session } = started("suggested");
    session.push("One\n\nTwo\n\n");
    expect(editor.run("acceptSuggestion", { suggestion: idOf(editor) }).ok).toBe(true);
    apply(editor, [{ type: "remove_inline", blockId: session.blockIds[0]!, offset: 0, length: 1 }]);
    session.push("Three\n\n");
    expect(session.state).toBe("streaming");
    cancel(editor, session);
    expect(textsIn(editor)).toEqual(["Title", "ne", "Two", "Notes"]);
  });
});

test("whatever people do while an answer arrives, cancel loses nothing they wrote and leaves nothing untouched", () => {
  // The answer is in capitals and what people type in small letters, so the text says whose it is.
  const step = fc.record({ kind: fc.constantFrom("push", "type", "type", "remote", "split", "merge", "move", "undo", "redo"), block: fc.nat(), at: fc.nat() });
  fc.assert(
    fc.property(fc.constantFrom(...modeNames), fc.array(step, { maxLength: 15 }), (mode, steps) => {
      const { editor, session } = started(mode, [paragraph("title", "t"), paragraph("notes", "n")]);
      const pieces = ["ONE\n\nTWO\n\n", "- A\n- B\n", "- C\n", "\nTHREE\n\n", "FOUR\n\n"];
      let count = 0;
      for (const { kind, block, at } of steps) {
        const blocks = [...textBlocks(editor.doc)];
        const target = blocks[block % blocks.length]!;
        const offset = at % (contentText(target.content!).length + 1);
        count++;
        if (kind === "push" && session.state === "streaming" && pieces.length > 0) session.push(pieces.shift()!);
        else if (kind === "type") editor.apply({ ops: [typed(target.id, offset, "abcdefgh"[count % 8]!)], actor: you });
        else if (kind === "remote") editor.applyRemote({ ops: [typed(target.id, offset, "z")], actor: other });
        else if (kind === "split") editor.apply({ ops: [{ type: "split_block", blockId: target.id, offset, newBlockId: `n${count}` }], actor: you });
        else if (kind === "merge" && blocks[0] !== target) editor.apply({ ops: [{ type: "merge_block", blockId: target.id, intoBlockId: blocks[blocks.indexOf(target) - 1]!.id }], actor: you });
        else if (kind === "move") editor.apply({ ops: [{ type: "move_block", blockId: editor.doc.blocks[block % editor.doc.blocks.length]!.id, parentId: null, index: at % editor.doc.blocks.length }], actor: you });
        else if (kind === "undo" || kind === "redo") editor.run(kind);
      }
      const small = (): string => [...textsIn(editor).join("")].filter((letter) => letter >= "a").sort().join("");
      const before = small();
      if (session.state === "streaming" || session.state === "failed") cancel(editor, session);
      expect(small()).toBe(before);
      if (steps.every(({ kind }) => kind === "push")) expect(textsIn(editor)).toEqual(["t", "n"]);
    }),
    { numRuns: propertyRuns() },
  );
});

test("a long list that arrives item by item is cancelled quickly", () => {
  const run = (): void => {
    const { editor, session } = started("suggested");
    session.push(Array.from({ length: 1_500 }, (_, index) => `- item ${index}\n`).join(""));
    for (let i = 0; i < 50; i++) session.push(`- more ${i}\n`);
    cancel(editor, session);
    expect(textsIn(editor)).toEqual(["Title", "Notes"]);
  };
  run();
  expect(timeFastest(run).ms).toBeLessThan(timeBudgetMs());
});

describe("taking out an answer that is finished", () => {
  test("what the agent wrote goes, what the person typed stays, and one undo brings it back", () => {
    const { editor, session } = started("the agent's own");
    session.push("One\n\nTwo\n\nThree");
    expect(session.takeOut(you)).toMatchObject({ ok: false, error: { code: "stream_not_finished" } });
    expect(session.finish().ok).toBe(true);
    apply(editor, [typed(session.blockIds[1]!, 3, " mine"), typed("notes", 5, " too")]);
    const { doc } = editor;
    expect(session.takeOut(you).ok).toBe(true);
    expect(textsIn(editor)).toEqual(["Title", "Two mine", "Notes too"]);
    expect(session.keptBlockIds).toEqual([session.blockIds[1]]);
    expect(session.takeOut(you)).toMatchObject({ ok: false, error: { code: "nothing_to_take_out" } });
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc).toEqual(doc);
    expect(editor.run("redo").ok).toBe(true);
    expect(textsIn(editor)).toEqual(["Title", "Two mine", "Notes too"]);
    editor.run("undo");
    expect(session.takeOut(you).ok).toBe(true);
  });

  test("whatever people did to it, nothing they typed is lost, and undo brings back the text as it was", () => {
    const step = fc.record({ kind: fc.constantFrom("type", "type", "remote", "split", "merge", "move", "undo", "redo"), block: fc.nat(), at: fc.nat() });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
        const { editor, session } = started("the agent's own", [paragraph("title", "t"), paragraph("notes", "n")]);
        session.push("ONE\n\nTWO\n\n- A\n- B\n\nTHREE");
        session.finish();
        steps.forEach(({ kind, block, at }, index) => {
          const blocks = [...textBlocks(editor.doc)];
          const target = blocks[block % blocks.length]!;
          const offset = at % (contentText(target.content!).length + 1);
          if (kind === "type") editor.apply({ ops: [typed(target.id, offset, "abcdefgh"[index % 8]!)], actor: you });
          else if (kind === "remote") editor.applyRemote({ ops: [typed(target.id, offset, "z")], actor: other });
          else if (kind === "split") editor.apply({ ops: [{ type: "split_block", blockId: target.id, offset, newBlockId: `n${index}` }], actor: you });
          else if (kind === "merge" && blocks[0] !== target) editor.apply({ ops: [{ type: "merge_block", blockId: target.id, intoBlockId: blocks[blocks.indexOf(target) - 1]!.id }], actor: you });
          else if (kind === "move") editor.apply({ ops: [{ type: "move_block", blockId: editor.doc.blocks[block % editor.doc.blocks.length]!.id, parentId: null, index: at % editor.doc.blocks.length }], actor: you });
          else if (kind === "undo" || kind === "redo") editor.run(kind);
        });
        const small = (): string => [...textsIn(editor).join("")].filter((letter) => letter >= "a").sort().join("");
        const [typedBefore, textsBefore] = [small(), textsIn(editor)];
        const { ok } = session.takeOut(you);
        expect(small()).toBe(typedBefore);
        if (!ok) return;
        expect(editor.run("undo").ok).toBe(true);
        expect(textsIn(editor)).toEqual(textsBefore);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
