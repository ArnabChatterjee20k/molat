import * as Y from "yjs";
import { createEditor, type Block, type Doc, type Editor } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { splitUnderLimit } from "../../offline/src/update-batches.ts";
import { bindEditor, bindYDoc, readDoc, type EditorBinding } from "../src/index.ts";

const bindings: EditorBinding[] = [];
afterEach(() => {
  for (const binding of bindings.splice(0)) binding.destroy();
});

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });

/** Two editors on one shared document; each one's edits reach the other in updates of at most `limit` bytes. */
function twoPeople(blocks: readonly Block[], limit: number): { ada: Editor; grace: Editor; exchange: (onPart?: (part: Uint8Array) => void) => number } {
  const start = new Y.Doc();
  const writer = bindYDoc(start, { onRemoteTransaction: () => {} });
  writer.applyOperations(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  writer.destroy();
  const ydocs = [new Y.Doc(), new Y.Doc()];
  const waiting: Uint8Array[][] = [[], []];
  const editors = ydocs.map((ydoc, i) => {
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(start));
    const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: i === 0 ? "ada" : "grace" } });
    bindings.push(bindEditor(ydoc, editor));
    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "peer") waiting[i]!.push(update);
    });
    return editor;
  });
  const exchange = (onPart?: (part: Uint8Array) => void): number => {
    let sent = 0;
    waiting.forEach((updates, i) => {
      for (const update of updates.splice(0).flatMap((whole) => splitUnderLimit(whole, limit))) {
        expect(update.byteLength).toBeLessThanOrEqual(limit);
        onPart?.(update);
        Y.applyUpdate(ydocs[1 - i]!, update, "peer");
        sent++;
      }
    });
    return sent;
  };
  return { ada: editors[0]!, grace: editors[1]!, exchange };
}

const caretAt = (editor: Editor, blockId: string, offset: number): void => {
  const point = { blockId, offset };
  expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point }, addToHistory: false }).ok).toBe(true);
};
const lines = (doc: Doc): string[] => doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));

const pastes: [name: string, paste: (editor: Editor, count: number) => boolean][] = [
  ["plain text", (editor, count) => editor.run("insertText", { text: Array.from({ length: count }, (_, i) => `line ${i}`).join("\n") }).ok],
  ["formatted text", (editor, count) => editor.run("insertContent", { blocks: Array.from({ length: count }, (_, i) => ({ id: `n${i}`, type: "paragraph", content: [{ text: `line ${i}`, marks: [{ type: "bold" }] }] })) }).ok],
];

describe("a long paste with two people editing", () => {
  for (const [name, paste] of pastes) {
    it(`${name}: arrives in parts, keeps what the other types meanwhile, and is undone in one step`, () => {
      const { ada, grace, exchange } = twoPeople([paragraph("a", "ab"), paragraph("z", "end")], 16 * 1024);
      caretAt(ada, "a", 1);
      expect(paste(ada, 500)).toBe(true);
      caretAt(grace, "z", 3);
      expect(grace.run("insertText", { text: "!" }).ok).toBe(true);
      expect(exchange()).toBeGreaterThan(5);
      const pasted = Array.from({ length: 500 }, (_, i) => `line ${i}`);
      const both = [`a${pasted[0]}`, ...pasted.slice(1, -1), `${pasted[499]}b`, "end!"];
      expect(lines(ada.doc)).toEqual(both);
      expect(lines(grace.doc)).toEqual(both);

      expect(ada.run("undo").ok).toBe(true);
      exchange();
      expect(lines(ada.doc)).toEqual(["ab", "end!"]);
      expect(lines(grace.doc)).toEqual(["ab", "end!"]);
      expect(ada.can("undo")).toBe(false);
    });
  }

  for (const [name, paste] of pastes) {
    it(`${name}: takes as much of the shared document for each line however long the paste is`, () => {
      const bytesPerLine = (count: number): number => {
        const { ada, exchange } = twoPeople([paragraph("a", "ab"), paragraph("z", "end")], 1024 * 1024);
        caretAt(ada, "a", 1);
        expect(paste(ada, count)).toBe(true);
        const parts: number[] = [];
        exchange((part) => parts.push(part.byteLength));
        return parts.reduce((sum, bytes) => sum + bytes, 0) / count;
      };
      expect(bytesPerLine(4000)).toBeLessThan(bytesPerLine(400) * 1.2);
    });
  }

  // Each is held to the budget by itself, as someone waits for one and then the other.
  // large-paste-growth.test.ts checks that the work grows in step with the lines.
  it("goes into the shared document, and out again, within the time budget", () => {
    const { ada } = twoPeople([paragraph("a", "ab")], 1024 * 1024);
    caretAt(ada, "a", 1);
    const text = "some text\n".repeat(2000);
    const paste = () => ada.run("insertText", { text }).ok;
    const undo = () => ada.run("undo").ok;
    expect(paste() && undo()).toBe(true);
    let pasteMs = Infinity;
    let undoMs = Infinity;
    for (let run = 0; run < 3; run++) {
      const pasted = timeFastest(paste, 1);
      const undone = timeFastest(undo, 1);
      expect(pasted.value && undone.value).toBe(true);
      pasteMs = Math.min(pasteMs, pasted.ms);
      undoMs = Math.min(undoMs, undone.ms);
    }
    expect(pasteMs).toBeLessThan(timeBudgetMs());
    expect(undoMs).toBeLessThan(timeBudgetMs());
  });
});
