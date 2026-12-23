// The engine's own account of the page: the visitor's and the agents' transactions, newest first, and a line to write more.
import { createEditor } from "@molat/engine";
import { ledgerLine } from "./ledger-line.ts";
import { visitorActor } from "./opening-document.ts";
import { enableControls, oncePerFrame, PageEditor, partOf } from "./page-editor.ts";
import { pageLedger, recordInLedger } from "./page-ledger.ts";
import type { LogLine } from "./transaction-log.ts";

const LINES_SHOWN = 12;

function rowOf({ number, author, kind, text }: LogLine): HTMLElement {
  const row = document.createElement("li");
  row.className = `ledger-line is-${kind}`;
  for (const [className, value] of [["ledger-number", number === null ? "" : String(number)], ["ledger-author", author], ["ledger-text", text]] as const) {
    const cell = document.createElement("span");
    cell.className = className;
    cell.textContent = value;
    row.append(cell);
  }
  return row;
}

export function mountLedger(piece: HTMLElement): void {
  const editor = createEditor({ doc: { blocks: [{ id: "line", type: "paragraph", content: [{ text: ledgerLine }] }] }, actor: visitorActor });
  recordInLedger(editor);
  const list = partOf(piece, "[data-ledger]");
  const count = partOf(piece, "[data-ledger-count]");
  const draw = (): void => {
    const { lines, count: total } = pageLedger;
    count.textContent = total === 0 ? "Nothing yet" : `${total} ${total === 1 ? "transaction" : "transactions"} on this page so far`;
    list.replaceChildren(...lines.slice(-LINES_SHOWN).reverse().map(rowOf));
  };
  pageLedger.onChange(oncePerFrame(draw));
  new PageEditor(partOf(piece, "[data-ledger-document]"), editor, { label: "A line to type in" });
  draw();
  enableControls(piece);
}
