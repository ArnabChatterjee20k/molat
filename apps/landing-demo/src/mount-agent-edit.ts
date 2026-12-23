// The code beside this piece, running: an agent's edit that names the version of the block it read, on a paragraph the visitor can change first.
import { blockHash, createEditor, findBlock, type Actor } from "@molat/engine";
import { enableControls, PageEditor, partOf } from "./page-editor.ts";
import { recordInLedger } from "./page-ledger.ts";

const releaseBot: Actor = { kind: "agent", id: "release-bot" };

export function mountAgentEdit(piece: HTMLElement): void {
  const editor = createEditor({ doc: { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "The release is planned for Friday." }] }] }, actor: { kind: "user", id: "you" } });
  const answer = partOf(piece, "[data-answer]");
  const readState = partOf(piece, "[data-read-state]");
  const read = (): string => {
    const block = findBlock(editor.doc, "p1");
    return block ? blockHash(block) : "";
  };
  let readHash = read();

  const draw = (): void => {
    readState.textContent = readHash === read() ? `Read: p1 at ${readHash}` : `Read: p1 at ${readHash}. You changed it since.`;
  };
  const show = (outcome: "ok" | "refused" | "note", text: string): void => {
    answer.dataset.outcome = outcome;
    answer.textContent = text;
  };

  recordInLedger(editor);
  editor.subscribe(({ docChanged }) => {
    if (docChanged) draw();
  });
  partOf(piece, "[data-run]").addEventListener("click", () => {
    const result = editor.apply({
      actor: releaseBot,
      ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "Update: " }] }],
      expectedBlocks: { p1: readHash },
    });
    if (result.ok) {
      readHash = read();
      show("ok", "ok: true\nThe agent wrote “Update: ”. Now change a word yourself and run it again.");
    } else show("refused", `${result.error.code}\n${result.error.message}\nfix: ${result.error.fix ?? ""}`);
    draw();
  });
  partOf(piece, "[data-read-again]").addEventListener("click", () => {
    readHash = read();
    show("note", "The agent read p1 as it is now.");
    draw();
  });
  new PageEditor(partOf(piece, "[data-agent-document]"), editor, { label: "The paragraph the agent edits" });
  draw();
  enableControls(piece);
}
