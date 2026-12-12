import type { Doc } from "@molat/engine";
import { mountView, type EditorView, type InputMode } from "@molat/view";
// TEMPORARY: the fake controller stands in for the engine until issue 2 lands; then this becomes createEditor().
import { docText, FakeController } from "../../../packages/view/test/fake-controller.ts";

declare global {
  interface Window {
    /** Handles for e2e tests and manual poking in the console. */
    molat: { controller: FakeController; view: EditorView; text(): string };
  }
}

const sample: Doc = {
  blocks: [
    { id: "title", type: "heading", attrs: { level: 1 }, content: [{ text: "Molat playground" }] },
    {
      id: "intro",
      type: "paragraph",
      content: [
        { text: "Type here. " },
        { text: "Bold", marks: [{ type: "bold" }] },
        { text: " and " },
        { text: "italic", marks: [{ type: "italic" }] },
        { text: " text, a mention " },
        { type: "mention", attrs: { id: "u1", label: "ana" } },
        { text: " and a link to " },
        { text: "example.com", marks: [{ type: "link", attrs: { href: "https://example.com" } }] },
        { text: "." },
      ],
    },
    { id: "empty", type: "paragraph", content: [] },
    {
      id: "list",
      type: "bullet_list",
      children: [
        { id: "li1", type: "list_item", children: [{ id: "li1p", type: "paragraph", content: [{ text: "First item" }] }] },
        { id: "li2", type: "list_item", children: [{ id: "li2p", type: "paragraph", content: [{ text: "Second item" }] }] },
      ],
    },
    { id: "rule", type: "horizontal_rule" },
    { id: "last", type: "paragraph", content: [{ text: "Last paragraph." }] },
  ],
};

/** Two short paragraphs with ids p1 and p2, for e2e tests (`?doc=plain`). */
const plain: Doc = {
  blocks: [
    { id: "p1", type: "paragraph", content: [{ text: "one" }] },
    { id: "p2", type: "paragraph", content: [{ text: "two" }] },
  ],
};

const params = new URLSearchParams(location.search);
const input = (params.get("input") as InputMode | null) ?? "auto";
const controller = new FakeController(params.get("doc") === "plain" ? plain : sample);
const view = mountView(document.getElementById("editor")!, controller, { input });
controller.rectProvider = (target) => view.rectOf(target);
controller.focusProvider = () => view.focus();
window.molat = { controller, view, text: () => docText(controller.doc) };

document.getElementById("mode")!.textContent = view.inputMode;
const state = document.getElementById("state")!;
const showState = () => {
  state.textContent = JSON.stringify({ selection: controller.selection, doc: controller.doc }, null, 2);
};
controller.subscribe(showState);
showState();
