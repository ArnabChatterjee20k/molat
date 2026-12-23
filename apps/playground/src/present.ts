import { createEditor, type Editor } from "@molat/engine";
import "@molat/elements";
import "@molat/elements/styles.css";
import type { MolatPresentation } from "@molat/elements";
import { deck, deckSchema } from "./deck.ts";
import { saveFile } from "./save-file.ts";

declare global {
  interface Window {
    /** Handles for e2e tests and manual poking in the console. */
    molatPresent: { editor: Editor; element: MolatPresentation };
  }
}

const editor = createEditor({ schema: deckSchema, doc: deck });
const element = document.querySelector<MolatPresentation>("molat-presentation")!;
const theme = new URLSearchParams(location.search).get("theme");
if (theme) element.setAttribute("theme", theme);
element.controller = editor;
document.getElementById("present")!.addEventListener("click", () => element.open());
window.molatPresent = { editor, element };

// The converters are loaded when a file is asked for: the page doesn't need them to open.

/** Saves the deck as a PDF with one page for each slide. */
document.getElementById("download-pdf")!.addEventListener("click", async () => {
  const { exportSlidesPdf } = await import("@molat/pdf");
  saveFile(await exportSlidesPdf(editor.doc, { notesType: "notes" }), "application/pdf", "deck.pdf");
});

/** Saves the deck as PowerPoint, with the speaker notes on each slide's notes page. */
document.getElementById("download-pptx")!.addEventListener("click", async () => {
  const { exportPptx } = await import("@molat/convert");
  saveFile(await exportPptx(editor.doc, { notesType: "notes" }), "application/vnd.openxmlformats-officedocument.presentationml.presentation", "deck.pptx");
});
