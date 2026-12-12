import { createEditor, type Doc, type Editor } from "@molat/engine";
import "@molat/elements";
import "@molat/elements/styles.css";
import type { MolatPresentation } from "@molat/elements";

declare global {
  interface Window {
    /** Handles for e2e tests and manual poking in the console. */
    molatPresent: { editor: Editor; element: MolatPresentation };
  }
}

const para = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });

const deck: Doc = {
  blocks: [
    { id: "intro", type: "heading", attrs: { level: 1 }, content: [{ text: "Molat" }] },
    para("intro-1", "A rich-text editor you can present from."),
    { id: "plan", type: "heading", attrs: { level: 1 }, content: [{ text: "Plan" }] },
    {
      id: "plan-list",
      type: "bullet_list",
      children: [
        { id: "pl1", type: "list_item", children: [para("pl1p", "Headings become slides")] },
        { id: "pl2", type: "list_item", children: [para("pl2p", "Rules split slides too")] },
      ],
    },
    { id: "rule", type: "horizontal_rule" },
    para("question", "Questions?"),
    { id: "long", type: "heading", attrs: { level: 1 }, content: [{ text: "A long slide" }] },
    ...Array.from({ length: 30 }, (_, i) => para(`long-${i}`, `Line ${i + 1} of a slide with more text than fits.`)),
  ],
};

const editor = createEditor({ doc: deck });
const element = document.querySelector<MolatPresentation>("molat-presentation")!;
const theme = new URLSearchParams(location.search).get("theme");
if (theme) element.setAttribute("theme", theme);
element.controller = editor;
document.getElementById("present")!.addEventListener("click", () => element.open());
window.molatPresent = { editor, element };
