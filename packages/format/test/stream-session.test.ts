import { createEditor, defaultSchema, validateDoc } from "@molat/engine";
import type { Block, Doc, Editor, Selection } from "@molat/engine";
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

function start(editor: Editor, options: { at?: "caret" | { after: string }; maxPendingLength?: number } = {}): StreamSession {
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
