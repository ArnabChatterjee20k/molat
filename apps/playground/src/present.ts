import { chartBlock } from "@molat/charts";
import { exportPptx } from "@molat/convert";
import { createEditor, type Editor } from "@molat/engine";
import "@molat/elements";
import "@molat/elements/styles.css";
import type { MolatPresentation } from "@molat/elements";
import { exportSlidesPdf } from "@molat/pdf";
import { deck, deckSchema } from "./deck.ts";

declare global {
  interface Window {
    /** Handles for e2e tests and manual poking in the console. */
    molatPresent: { editor: Editor; element: MolatPresentation };
  }
}

const editor = createEditor({ schema: deckSchema, blocks: [chartBlock], doc: deck });
const element = document.querySelector<MolatPresentation>("molat-presentation")!;
const theme = new URLSearchParams(location.search).get("theme");
if (theme) element.setAttribute("theme", theme);
element.controller = editor;
document.getElementById("present")!.addEventListener("click", () => element.open());
window.molatPresent = { editor, element };

/** Hands the browser a file to save. */
function save(bytes: Uint8Array, type: string, name: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/** Saves the deck as a PDF with one page for each slide. */
document.getElementById("download-pdf")!.addEventListener("click", async () => {
  save(await exportSlidesPdf(editor.doc, { notesType: "notes" }), "application/pdf", "deck.pdf");
});

/** Saves the deck as PowerPoint, with the speaker notes on each slide's notes page. */
document.getElementById("download-pptx")!.addEventListener("click", async () => {
  save(await exportPptx(editor.doc, { notesType: "notes" }), "application/vnd.openxmlformats-officedocument.presentationml.presentation", "deck.pptx");
});
