// "Anything can wait": an editor in suggestion mode, buttons for edits to whole blocks, and the list of what is pending.
import { createEditor, type Editor } from "@molat/engine";
import { editBlock, selectedBlock, type BlockEditName } from "./block-edits.ts";
import { reviewedChecklist } from "./launch-checklist.ts";
import { visitorActor } from "./opening-document.ts";
import { enableControls, keepCaretOnPress, oncePerFrame, PageEditor, partOf } from "./page-editor.ts";
import { recordInLedger } from "./page-ledger.ts";

export function mountSuggestions(piece: HTMLElement): void {
  const place = partOf(piece, "[data-suggestions-document]");
  const status = partOf(piece, "[data-suggestions-status]");
  const modeSwitch = partOf(piece, "[data-suggesting]");
  const marker = document.createElement("span");
  marker.className = "block-marker";
  marker.setAttribute("aria-hidden", "true");
  let editor!: Editor;

  const start = (): void => {
    editor = createEditor({ doc: reviewedChecklist(), actor: visitorActor });
    editor.command("setSuggesting", { on: true });
    // The buttons have a block to work on before anyone clicks in the text.
    const caret = { blockId: "announce", offset: 0 };
    editor.apply({ ops: [], actor: visitorActor, selectionAfter: { kind: "text", anchor: caret, head: caret }, addToHistory: false });
    recordInLedger(editor);
    editor.subscribe(scheduleDraw);
  };
  const draw = (): void => {
    modeSwitch.setAttribute("aria-checked", String(editor.isActive("suggesting")));
    const block = selectedBlock(editor);
    const rect = block === null ? null : (shown.view?.rectOf(block) ?? null);
    marker.hidden = !rect;
    if (!rect) return;
    const { y } = place.getBoundingClientRect();
    marker.style.transform = `translateY(${rect.y - y}px)`;
    marker.style.height = `${rect.height}px`;
  };
  const scheduleDraw = oncePerFrame(draw);

  start();
  const shown = new PageEditor(place, editor, { label: "Launch checklist" });
  const panel = document.createElement("molat-suggestions-panel");
  panel.setAttribute("aria-label", "Suggestions");
  const card = document.createElement("molat-suggestion-card");
  panel.controller = editor;
  card.controller = editor;
  partOf(piece, "[data-suggestions-panel]").replaceChildren(panel);
  place.append(marker, card);

  for (const button of piece.querySelectorAll<HTMLElement>("[data-block-edit]")) {
    keepCaretOnPress(button);
    button.addEventListener("click", () => {
      const result = editBlock(editor, button.dataset.blockEdit as BlockEditName);
      status.textContent = result === null ? "It can’t go any further." : result.ok ? "" : result.error.message;
    });
  }
  modeSwitch.addEventListener("click", () => {
    editor.command("setSuggesting", { on: !editor.isActive("suggesting") });
    status.textContent = "";
  });
  const resetButton = partOf(piece, "[data-reset]");
  resetButton.addEventListener("click", () => {
    start();
    shown.show(editor);
    panel.controller = editor;
    card.controller = editor;
    status.textContent = "";
    draw();
  });
  keepCaretOnPress(modeSwitch, resetButton);
  new ResizeObserver(scheduleDraw).observe(place);
  enableControls(piece);
  scheduleDraw();
}
