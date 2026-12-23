// One document, several ways out: the report in the editor, the Markdown file it is stored as, its slides, its PDF and its PowerPoint file.
import { chartBlock } from "@molat/charts";
import type { MolatPresentation } from "@molat/elements";
import { createEditor, type Editor } from "@molat/engine";
import { toMarkdown } from "@molat/format";
import { latencyReport } from "./latency-report.ts";
import { lineDiff } from "./line-diff.ts";
import { enableControls, keepCaretOnPress, oncePerFrame, PageEditor, partOf, setAvailable } from "./page-editor.ts";
import { recordInLedger } from "./page-ledger.ts";

/** The heading level that starts a slide: the report's headings sit below the page's own. */
const SLIDE_HEADING = 3;

function save(bytes: Uint8Array, type: string, name: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

export function mountReport(piece: HTMLElement): void {
  const status = partOf(piece, "[data-report-status]");
  const file = partOf(piece, "[data-file]");
  const readOnlySwitch = partOf(piece, "[data-read-only]");
  const undoButton = partOf(piece, "[data-undo]");
  const resetButton = partOf(piece, "[data-reset]");
  let editor!: Editor;
  /** The file as it was when the page opened: what a commit would be compared with. */
  let stored = "";

  const start = (): void => {
    editor = createEditor({ doc: latencyReport, actor: { kind: "user", id: "you" }, blocks: [chartBlock] });
    stored = toMarkdown(editor.doc, { ids: true });
    recordInLedger(editor);
    editor.subscribe(({ docChanged }) => {
      if (docChanged) scheduleDraw();
    });
  };
  const draw = (): void => {
    const lines = lineDiff(stored, toMarkdown(editor.doc, { ids: true }));
    const added = lines.filter(({ kind }) => kind === "added").length;
    const removed = lines.filter(({ kind }) => kind === "removed").length;
    partOf(piece, "[data-file-changes]").textContent = added + removed === 0 ? "nothing to commit" : `+${added} −${removed}`;
    file.replaceChildren(
      ...lines.map(({ kind, text }) => {
        const line = document.createElement(kind === "added" ? "ins" : kind === "removed" ? "del" : "span");
        line.textContent = `${text}\n`;
        return line;
      }),
    );
    setAvailable(undoButton, !shown.element.readOnly && editor.can("undo"));
    setAvailable(resetButton, !shown.element.readOnly);
  };
  const scheduleDraw = oncePerFrame(draw);

  start();
  const shown = new PageEditor(partOf(piece, "[data-report-document]"), editor, { label: "Latency report", customBlocks: [chartBlock] });
  const slides = document.createElement("molat-presentation") as MolatPresentation;
  slides.setAttribute("heading-level", String(SLIDE_HEADING));
  slides.controller = editor;
  piece.append(slides);

  partOf(piece, "[data-present]").addEventListener("click", () => slides.open(0));
  readOnlySwitch.addEventListener("click", () => {
    shown.element.readOnly = !shown.element.readOnly;
    readOnlySwitch.setAttribute("aria-checked", String(shown.element.readOnly));
    draw();
  });
  // Read-only holds for the buttons beside the text as well.
  undoButton.addEventListener("click", () => {
    if (!shown.element.readOnly) editor.command("undo");
  });
  resetButton.addEventListener("click", () => {
    if (shown.element.readOnly) return;
    start();
    shown.show(editor);
    slides.controller = editor;
    status.textContent = "";
    draw();
  });
  keepCaretOnPress(undoButton, readOnlySwitch, resetButton);

  /** Makes a file when asked: the writers load with the first one. */
  const offerFile = (selector: string, name: string, type: string, write: () => Promise<Uint8Array>): void => {
    partOf(piece, selector).addEventListener("click", async () => {
      status.textContent = `Making ${name}…`;
      try {
        save(await write(), type, name);
        status.textContent = `${name} is in your downloads, made in this browser.`;
      } catch (error) {
        console.error(error);
        status.textContent = `${name} could not be made. Try again.`;
      }
    });
  };
  offerFile("[data-pdf]", "latency.pdf", "application/pdf", async () => (await import("@molat/pdf")).exportPdf(editor.doc));
  offerFile("[data-pptx]", "latency.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", async () => (await import("@molat/convert")).exportPptx(editor.doc, { headingLevel: SLIDE_HEADING }));

  draw();
  enableControls(piece);
}
