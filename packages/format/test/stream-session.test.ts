import { createEditor, defaultSchema, findBlockSuggestions, findSuggestions, validateDoc } from "@molat/engine";
import type { Actor, Block, Doc, Editor, Selection } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { fromMarkdown, startStreamSession } from "../src/index.ts";
import type { StreamSession } from "../src/index.ts";
import { sampleAnswer } from "./stream-sample.ts";

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const caretIn = (blockId: string, offset = 0): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });

function setup(blocks: Block[] = [paragraph("p1", "Before"), paragraph("p2", "After")], selection: Selection = caretIn("p1", 6)): { editor: Editor; original: Doc } {
  const editor = createEditor({ doc: { blocks }, selection });
  return { editor, original: editor.doc };
}

function start(editor: Editor, options: { at?: "caret" | { after: string }; maxPendingLength?: number; asSuggestion?: { author: Actor }; actor?: Actor } = {}): StreamSession {
  const started = startStreamSession({ controller: editor, schema: editor.schema.spec, ...options });
  if (!started.ok) throw new Error(started.error.message);
  return started.value;
}

function assertValid(editor: Editor): void {
  const valid = validateDoc(editor.doc, defaultSchema);
  if (!valid.ok) throw new Error(`invalid document: ${valid.error.message}`);
}

async function* inPieces(text: string, size: number): AsyncGenerator<string> {
  for (let from = 0; from < text.length; from += size) yield text.slice(from, from + size);
}

const typesOf = (blocks: readonly Block[]) => blocks.map((block) => block.type);

describe("a stream session", () => {
  const whole = fromMarkdown(sampleAnswer, defaultSchema.spec);
  if (!whole.ok) throw new Error(whole.error.message);

  test("inserts the answer after the caret's block, valid after every piece, whatever the piece size", async () => {
    for (const size of [1, 3, 7, 50, sampleAnswer.length]) {
      const { editor } = setup();
      const session = start(editor);
      for await (const piece of inPieces(sampleAnswer, size)) {
        expect(session.push(piece).ok).toBe(true);
        assertValid(editor);
      }
      expect(session.finish().ok).toBe(true);
      assertValid(editor);
      expect(session.state).toBe("finished");
      const blocks = editor.doc.blocks;
      expect(typesOf(blocks)).toEqual(["paragraph", ...typesOf(whole.value.blocks), "paragraph"]);
      expect(blocks[0]!.id).toBe("p1");
      expect(blocks.at(-1)!.id).toBe("p2");
      expect(session.blockIds).toEqual(blocks.slice(1, -1).map((block) => block.id));
    }
  });

  test("lists nest, and the table and code block arrive whole", async () => {
    const { editor } = setup();
    const session = start(editor);
    const tableRowCounts = new Set<number>();
    for await (const piece of inPieces(sampleAnswer, 5)) {
      session.push(piece);
      const table = editor.doc.blocks.find((block) => block.type === "table");
      if (table) tableRowCounts.add(table.children!.filter((child) => child.type === "table_row").length);
    }
    session.finish();
    // The table is never in the document with fewer rows than it ends with.
    expect([...tableRowCounts]).toEqual([3]);
    const list = editor.doc.blocks.find((block) => block.type === "bullet_list")!;
    expect(list.children![0]!.children!.map((child) => child.type)).toEqual(["paragraph", "bullet_list"]);
    const code = editor.doc.blocks.find((block) => block.type === "code_block")!;
    expect(code.content).toEqual([{ text: "const a = 1;\n\nconst b = 2;" }]);
  });

  test("the pending text and state are reported to subscribers", () => {
    const { editor } = setup();
    const session = start(editor);
    const pendings: string[] = [];
    session.subscribe(() => pendings.push(session.pending));
    session.push("Hello wor");
    session.push("ld\n\nNext");
    expect(pendings).toEqual(["Hello wor", "Next"]);
    expect(editor.doc.blocks).toHaveLength(3);
    session.finish();
    expect(session.pending).toBe("");
  });

  test("one undo removes the whole answer, and redo brings it back", async () => {
    const { editor, original } = setup();
    const session = start(editor);
    expect((await session.consume(inPieces(sampleAnswer, 11))).ok).toBe(true);
    const after = editor.doc;
    expect(after.blocks.length).toBeGreaterThan(original.blocks.length + 3);
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc).toEqual(original);
    expect(editor.run("redo").ok).toBe(true);
    expect(editor.doc).toEqual(after);
  });

  test("cancel while streaming leaves the document as it was and ends the session", async () => {
    const { editor, original } = setup();
    const session = start(editor);
    for await (const piece of inPieces(sampleAnswer.slice(0, 120), 9)) session.push(piece);
    expect(editor.doc.blocks.length).toBeGreaterThan(original.blocks.length);
    expect(session.cancel().ok).toBe(true);
    expect(editor.doc).toEqual(original);
    expect(session.state).toBe("cancelled");
    expect(session.pending).toBe("");
    expect(session.blockIds).toEqual([]);
    expect(session.push("more\n\n").ok).toBe(false);
    expect(editor.doc).toEqual(original);
  });

  test("cancel with nothing inserted yet changes nothing", () => {
    const { editor, original } = setup();
    const session = start(editor);
    session.push("half a parag");
    const version = editor.version;
    expect(session.cancel().ok).toBe(true);
    expect(editor.version).toBe(version);
    expect(editor.doc).toEqual(original);
  });

  test("cancel after the user edited the document takes out only the answer", () => {
    const { editor } = setup();
    const session = start(editor);
    session.push("One\n\nTwo\n\n");
    const edited = editor.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 6, inlines: [{ text: "!" }] }], actor: editor.actor });
    expect(edited.ok).toBe(true);
    session.push("Three\n\n");
    expect(session.cancel().ok).toBe(true);
    expect(editor.doc.blocks.map((block) => block.id)).toEqual(["p1", "p2"]);
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "Before!" }]);
    assertValid(editor);
  });

  test("consume cancels when the signal aborts, and the document is as before", async () => {
    const { editor, original } = setup();
    const session = start(editor);
    const controller = new AbortController();
    async function* pieces(): AsyncGenerator<string> {
      yield "One\n\n";
      yield "Two\n\n";
      controller.abort();
      yield "Three\n\n";
      yield "Four\n\n";
    }
    const result = await session.consume(pieces(), controller.signal);
    expect(result.ok).toBe(true);
    expect(session.state).toBe("cancelled");
    expect(editor.doc).toEqual(original);
  });

  test("a stream that throws fails the session, keeps what arrived, and cancel removes it", async () => {
    const { editor, original } = setup();
    const session = start(editor);
    async function* broken(): AsyncGenerator<string> {
      yield "One\n\n";
      throw new Error("connection lost");
    }
    const result = await session.consume(broken());
    expect(!result.ok && result.error.code).toBe("stream_failed");
    expect(session.state).toBe("failed");
    expect(typesOf(editor.doc.blocks)).toEqual(["paragraph", "paragraph", "paragraph"]);
    expect(session.cancel().ok).toBe(true);
    expect(editor.doc).toEqual(original);
  });

  test("text that never finishes a block fails with stream_too_large and can be cancelled", () => {
    const { editor, original } = setup();
    const session = start(editor, { maxPendingLength: 200 });
    expect(session.push("Fine\n\n").ok).toBe(true);
    const result = session.push("```\n" + "x\n".repeat(200));
    expect(!result.ok && result.error.code).toBe("stream_too_large");
    expect(session.state).toBe("failed");
    expect(editor.doc.blocks).toHaveLength(3);
    expect(session.cancel().ok).toBe(true);
    expect(editor.doc).toEqual(original);
  });

  test("with a caret inside a list item, the answer goes after the whole list", () => {
    const list: Block = { id: "l1", type: "bullet_list", children: [{ id: "i1", type: "list_item", children: [paragraph("i1p", "item")] }] };
    const { editor } = setup([list, paragraph("p2", "After")], caretIn("i1p", 2));
    const session = start(editor);
    session.push("Answer\n\n");
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["bullet_list", "paragraph", "paragraph"]);
    expect(editor.doc.blocks[2]!.id).toBe("p2");
  });

  test("with after, the answer goes after that block; an unknown block fails to start", () => {
    const { editor } = setup();
    const session = start(editor, { at: { after: "p2" } });
    session.push("Answer\n\n");
    expect(editor.doc.blocks.map((block) => block.id).slice(0, 2)).toEqual(["p1", "p2"]);
    const missing = startStreamSession({ controller: editor, schema: editor.schema.spec, at: { after: "nope" } });
    expect(!missing.ok && missing.error.code).toBe("block_not_found");
  });

  test("suggestion and comment marks in the answer never reach the document", () => {
    const { editor } = setup();
    const session = start(editor);
    session.push(`x <span data-mark="insertion" data-attrs='{"suggestion":"s1","author":{"kind":"user","id":"u"}}'>y</span> <span data-mark="comment" data-attrs='{"thread":"t1"}'>z</span>\n\n`);
    const json = JSON.stringify(editor.doc);
    expect(json).not.toContain('"insertion"');
    expect(json).not.toContain('"comment"');
    expect(json).toContain("y");
  });
});

const agent: Actor = { kind: "agent", id: "writer", model: "test-model" };

describe("a stream session in suggestion mode", () => {
  const textOf = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");

  test("with the editor suggesting, the answer is one suggested insertion by the editor's actor, and the document stays valid", () => {
    const { editor } = setup();
    expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
    const session = start(editor);
    expect(session.push("# Title\n\nSome **bold** text\n\n- one\n- two\n\n").ok).toBe(true);
    expect(session.finish().ok).toBe(true);
    assertValid(editor);
    expect(session.state).toBe("finished");
    const suggestions = findBlockSuggestions(editor.doc);
    expect(suggestions.map(({ kind, blockId }) => [kind, blockId])).toEqual(session.blockIds.map((id) => ["insert", id]));
    expect(new Set(suggestions.map(({ suggestion }) => suggestion)).size).toBe(1);
    expect(suggestions[0]!.author).toEqual(editor.actor);
    // The text is new with its block, so it has no marks of its own.
    expect(findSuggestions(editor.doc)).toEqual([]);
  });

  test("with asSuggestion the agent is the author, even when the editor is not suggesting", () => {
    const { editor } = setup();
    const session = start(editor, { asSuggestion: { author: agent } });
    expect(session.push("One\n\nTwo\n\n").ok).toBe(true);
    assertValid(editor);
    const suggestions = findBlockSuggestions(editor.doc);
    expect(suggestions.map(({ blockId, author }) => [blockId, author])).toEqual(session.blockIds.map((id) => [id, agent]));
    expect(editor.doc.blocks.map(textOf)).toEqual(["Before", "One", "Two", "After"]);
  });

  test("accepting the answer keeps its blocks, and rejecting it leaves nothing of it", () => {
    for (const [command, texts] of [["acceptSuggestion", ["Before", "One", "", "After"]], ["rejectSuggestion", ["Before", "After"]]] as const) {
      const { editor, original } = setup();
      const session = start(editor, { asSuggestion: { author: agent } });
      session.push("One\n\n- two\n- three\n\n");
      session.finish();
      expect(editor.run(command, { suggestion: findBlockSuggestions(editor.doc)[0]!.suggestion }).ok).toBe(true);
      expect(editor.doc.blocks.map(textOf)).toEqual(texts);
      expect(findBlockSuggestions(editor.doc)).toEqual([]);
      if (command === "rejectSuggestion") expect(editor.doc).toEqual(original);
    }
  });

  test("rejecting the answer half way ends the stream quietly, with nothing left of it", async () => {
    const reject = (editor: Editor) => expect(editor.run("rejectSuggestion", { suggestion: findBlockSuggestions(editor.doc)[0]!.suggestion }).ok).toBe(true);
    // The rest of the answer comes as text that finishes a block, text that doesn't, or nothing more.
    for (const rest of ["Three\n\n", "Thr", null]) {
      const { editor, original } = setup();
      const session = start(editor, { asSuggestion: { author: agent } });
      const states: string[] = [];
      session.push("One\n\nTwo\n\nHalf");
      reject(editor);
      session.subscribe(() => states.push(session.state));
      expect((rest === null ? session.finish() : session.push(rest)).ok).toBe(true);
      expect(session).toMatchObject({ state: "cancelled", error: undefined, pending: "", blockIds: [] });
      expect(states).toEqual(["cancelled"]);
      expect(editor.doc).toEqual(original);
    }
    // Reading a stream stops there and reports no failure.
    const { editor, original } = setup();
    editor.run("setSuggesting", { on: true });
    const session = start(editor);
    let isClosed = false;
    async function* answer(): AsyncGenerator<string> {
      try {
        yield "One\n\nTwo\n\n";
        reject(editor);
        yield "Three\n\n";
        yield "Four\n\n";
      } finally {
        isClosed = true;
      }
    }
    expect((await session.consume(answer())).ok).toBe(true);
    expect(session.state).toBe("cancelled");
    expect(isClosed).toBe(true);
    expect(editor.doc).toEqual(original);
  });

  test("a stream whose last block is gone still fails while other blocks of the answer are left", () => {
    const { editor } = setup();
    const session = start(editor, { asSuggestion: { author: agent } });
    session.push("One\n\nTwo\n\n");
    expect(editor.apply({ ops: [{ type: "remove_block", blockId: session.blockIds[1]! }], actor: agent }).ok).toBe(true);
    const next = session.push("Three\n\n");
    expect(!next.ok && next.error.code).toBe("block_not_found");
    expect(session.state).toBe("failed");
  });

  test("cancel removes the blocks directly, not as a suggestion", () => {
    for (const asSuggestion of [undefined, { author: agent }]) {
      const { editor, original } = setup();
      editor.run("setSuggesting", { on: true });
      const session = start(editor, asSuggestion ? { asSuggestion } : {});
      session.push("One\n\nTwo\n\n");
      expect(findBlockSuggestions(editor.doc)).not.toHaveLength(0);
      expect(session.cancel().ok).toBe(true);
      expect(editor.doc).toEqual(original);
      expect(session.state).toBe("cancelled");
    }
  });

  test("the person's undo leaves a suggested answer, whole and still suggested", () => {
    const { editor } = setup();
    expect(editor.run("insertText", { text: "!" }).ok).toBe(true);
    const session = start(editor, { asSuggestion: { author: agent } });
    session.push("One\n\nTwo\n\n");
    session.finish();
    editor.run("undo");
    expect(editor.doc.blocks.map(textOf)).toEqual(["Before", "One", "Two", "After"]);
    expect(findBlockSuggestions(editor.doc).map(({ blockId }) => blockId)).toEqual(session.blockIds);
  });

  test("cancel of a suggested answer is not an undo step: undo does not bring it back (#479)", () => {
    for (const isSuggestingEditor of [false, true]) {
      const { editor, original } = setup();
      // The person's own earlier edit gives the undo something to take back; it must still be the only thing undo touches.
      expect(editor.run("insertText", { text: "!" }).ok).toBe(true);
      if (isSuggestingEditor) editor.run("setSuggesting", { on: true });
      const session = start(editor, { asSuggestion: { author: agent } });
      session.push("One\n\nTwo\n\n");
      expect(findBlockSuggestions(editor.doc)).not.toHaveLength(0);
      expect(session.cancel().ok).toBe(true);
      expect(findBlockSuggestions(editor.doc)).toHaveLength(0);
      expect(editor.doc.blocks.map(textOf)).toEqual(["Before!", "After"]);
      editor.run("setSuggesting", { on: false });
      editor.run("undo");
      editor.run("undo");
      expect(editor.doc.blocks.map((block) => block.id)).toEqual(original.blocks.map((block) => block.id));
      expect(editor.doc.blocks.map(textOf)).toEqual(["Before", "After"]);
    }
  });

  test("with an actor, the agent writes directly: the person's undo leaves the answer, and cancel takes it out", () => {
    const { editor, original } = setup();
    editor.run("setSuggesting", { on: true });
    const session = start(editor, { actor: agent });
    session.push("One\n\nTwo\n\n");
    assertValid(editor);
    expect(findBlockSuggestions(editor.doc)).toHaveLength(0);
    expect(editor.doc.blocks.map(textOf)).toEqual(["Before", "One", "Two", "After"]);
    editor.run("undo");
    expect(editor.doc.blocks.map(textOf)).toEqual(["Before", "One", "Two", "After"]);
    expect(session.cancel().ok).toBe(true);
    expect(editor.doc.blocks.map((block) => block.id)).toEqual(original.blocks.map((block) => block.id));
  });

  test("toggled mid-stream, each insert follows the mode at that time, and cancel takes out all of it", () => {
    const { editor, original } = setup();
    const session = start(editor);
    session.push("Plain\n\n");
    expect(findBlockSuggestions(editor.doc)).toHaveLength(0);
    editor.run("setSuggesting", { on: true });
    session.push("Suggested\n\n");
    expect(findBlockSuggestions(editor.doc)).not.toHaveLength(0);
    editor.run("setSuggesting", { on: false });
    session.push("Plain again\n\n");
    assertValid(editor);
    expect(session.blockIds).toHaveLength(3);
    expect(session.cancel().ok).toBe(true);
    expect(editor.doc).toEqual(original);
  });

  test("a code block, a table and a quote are valid as suggestions", () => {
    const { editor } = setup();
    const session = start(editor, { asSuggestion: { author: agent } });
    session.push("```ts\nconst a = 1;\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n> quote\n\n");
    session.finish();
    assertValid(editor);
    expect(session.state).toBe("finished");
  });
});

describe("a stream session after the document moved on", () => {
  test("when the last inserted block is wrapped in a quote, the next blocks go after the quote", () => {
    const { editor } = setup();
    const session = start(editor);
    session.push("One\n\nTwo\n\n");
    const [one, two] = session.blockIds;
    const place = editor.doc.blocks.findIndex((block) => block.id === two);
    const wrapped = editor.apply({
      ops: [
        { type: "remove_block", blockId: two! },
        { type: "insert_block", parentId: null, index: place, block: { id: "q1", type: "blockquote", children: [paragraph(two!, "Two")] } },
      ],
      actor: editor.actor,
    });
    expect(wrapped.ok).toBe(true);
    session.push("Three\n\nFour\n\n");
    assertValid(editor);
    const ids = editor.doc.blocks.map((block) => block.id);
    expect(ids.slice(0, 3)).toEqual(["p1", one, "q1"]);
    expect(editor.doc.blocks[3]!.type).toBe("paragraph");
    expect(editor.doc.blocks.at(-1)!.id).toBe("p2");
    expect(ids).toHaveLength(6);
  });

  test("a caret move between pushes leaves one undo step", () => {
    const { editor, original } = setup();
    const session = start(editor);
    session.push("One\n\n");
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: caretIn("p2", 1), addToHistory: false });
    session.push("Two\n\n");
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: caretIn("p1", 1), addToHistory: false });
    session.push("Three\n\n");
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc.blocks.map((block) => block.id)).toEqual(original.blocks.map((block) => block.id));
  });
});
