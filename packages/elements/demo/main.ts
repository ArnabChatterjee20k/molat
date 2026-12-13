// The demo wires the elements to the real engine (createEditor) and the real editing surface
// (@molat/view). A headless editor can't measure or focus, so the view answers rectOf and focus.
import { createEditor, type Editor } from "@molat/engine";
import { mountView } from "@molat/view";
import "../src/index.ts";
import type { MolatLinkPopover } from "../src/index.ts";

const editor = createEditor({
  doc: {
    blocks: [
      { id: "b1", type: "heading", attrs: { level: 1 }, content: [{ text: "Release notes" }] },
      {
        id: "b2",
        type: "paragraph",
        content: [
          { text: "Molat's toolbar, menus and popovers are " },
          { text: "custom elements", marks: [{ type: "bold" }] },
          { text: " built on " },
          { text: "ui-sdk", marks: [{ type: "link", attrs: { href: "https://ui-sdk.dev" } }] },
          { text: ". Select some text to format it." },
        ],
      },
      { id: "b3", type: "paragraph", content: [{ text: "Type / at the start of a line to change its block." }] },
      { id: "b4", type: "paragraph", content: [] },
    ],
  },
  selection: { kind: "text", anchor: { blockId: "b4", offset: 0 }, head: { blockId: "b4", offset: 0 } },
});

const surface = document.querySelector<HTMLElement>("#surface")!;
const links = document.querySelector<MolatLinkPopover>("molat-link-popover")!;

const controller = Object.assign(editor, {
  rectOf: (target: Parameters<Editor["rectOf"]>[0]) => view.rectOf(target),
  focus: () => view.focus(),
});
const view = mountView(surface, controller, { input: "contenteditable" });

// Mod-k is the one shortcut the view doesn't know: it opens the link popover.
surface.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
  event.preventDefault();
  links.edit();
});

for (const element of document.querySelectorAll<HTMLElement & { controller: unknown }>("molat-toolbar, molat-bubble-menu, molat-link-popover, molat-slash-menu")) {
  element.controller = controller;
}
