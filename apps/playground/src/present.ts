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

const editor = createEditor({ schema: deckSchema, doc: deck });
const element = document.querySelector<MolatPresentation>("molat-presentation")!;
const theme = new URLSearchParams(location.search).get("theme");
if (theme) element.setAttribute("theme", theme);
element.controller = editor;
document.getElementById("present")!.addEventListener("click", () => element.open());
window.molatPresent = { editor, element };

/** Saves the deck as a PDF with one page for each slide. */
document.getElementById("download-pdf")!.addEventListener("click", async () => {
  const bytes = await exportSlidesPdf(editor.doc, { notesType: "notes" });
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/pdf" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "deck.pdf";
  link.click();
  URL.revokeObjectURL(url);
});
