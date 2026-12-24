import { chartBlock } from "@molat/charts";
import { createEditor, type Editor } from "@molat/engine";
import "@molat/elements";
import "@molat/elements/styles.css";
import type { MolatPresentation } from "@molat/elements";
import { deck, deckSchema } from "./deck.ts";
import { offerFile } from "./save-file.ts";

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

// The converters are loaded when a file is asked for: the page doesn't need them to open.
// A page for each slide.
offerFile("download-pdf", "deck.pdf", async () => {
  const [{ exportSlidesPdf }, fonts] = await Promise.all([import("@molat/pdf"), import("./pdf-fonts.ts").then(({ loadPdfFonts }) => loadPdfFonts())]);
  return new Blob([(await exportSlidesPdf(editor.doc, { notesType: "notes", fonts })) as BlobPart], { type: "application/pdf" });
});
// The speaker notes go on each slide's notes page.
offerFile("download-pptx", "deck.pptx", async () => new Blob([(await (await import("@molat/convert")).exportPptx(editor.doc, { notesType: "notes" })) as BlobPart], { type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" }));
