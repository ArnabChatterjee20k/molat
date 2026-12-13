// The demo: two <molat-editor> panes on the real engine, each with its own Y.Doc, kept in step
// by passing every Yjs update straight to the other copy (what a server would relay).
import "@molat/elements";
import "@molat/elements/styles.css";
import { chartBlock } from "@molat/charts";
import type { MolatCommentPanel, MolatCommentPopover, MolatEditor, MolatSlashMenu } from "@molat/elements";
import { createMemoryBackend } from "@molat/backend-conformance/memory";
import { createEditor, type Actor, type Doc, type Editor } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "@molat/sync";
import type { InputMode } from "@molat/view";
import * as Y from "yjs";

declare global {
  interface Window {
    /** Each pane's editor, for e2e tests and poking in the console. */
    molatDemo: { a: Editor; b: Editor };
  }
}

const welcome: Doc = {
  blocks: [
    { id: "title", type: "heading", attrs: { level: 1 }, content: [{ text: "Welcome to Molat" }] },
    {
      id: "intro",
      type: "paragraph",
      content: [
        { text: "This page runs two editors on one document. Type in either one and the other follows. Select text to make it " },
        { text: "bold", marks: [{ type: "bold" }] },
        { text: ", " },
        { text: "italic", marks: [{ type: "italic" }] },
        { text: " or a " },
        { text: "link", marks: [{ type: "link", attrs: { href: "https://example.com" } }] },
        { text: "." },
      ],
    },
    {
      id: "tips",
      type: "bullet_list",
      children: [
        { id: "tip-slash", type: "list_item", children: [{ id: "tip-slash-text", type: "paragraph", content: [{ text: "Type / on an empty line to pick a block." }] }] },
        { id: "tip-undo", type: "list_item", children: [{ id: "tip-undo-text", type: "paragraph", content: [{ text: "Undo only takes back your own edits." }] }] },
      ],
    },
    { id: "start", type: "paragraph", content: [{ text: "Start writing here: " }] },
  ],
};

/** Origin of updates that came from the other copy, so they aren't sent back. */
const fromPeer = Symbol("peer");

function connect(a: Y.Doc, b: Y.Doc): void {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a), fromPeer);
  a.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== fromPeer) Y.applyUpdate(b, update, fromPeer);
  });
  b.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== fromPeer) Y.applyUpdate(a, update, fromPeer);
  });
}

/** Writes the starting document into an empty Y.Doc. */
function seed(ydoc: Y.Doc, doc: Doc): void {
  const writer = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  writer.applyOperations(doc.blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })));
  writer.destroy();
}

/** The comment threads of the demo document. Both panes read and write the same threads, each as its own person. */
const memoryBackend = createMemoryBackend();
const documentId = "playground-welcome";

const input = (new URLSearchParams(location.search).get("input") as InputMode | null) ?? "auto";

/** Shows `ydoc` in the `<molat-editor>` with this id, edited as `actor`, and keeps the two in step. */
function mountPane(id: string, ydoc: Y.Doc, actor: Actor): Editor {
  const element = document.getElementById(id) as MolatEditor;
  const editor = createEditor({ doc: readDoc(ydoc), actor, blocks: [chartBlock] });
  bindEditor(ydoc, editor);
  element.viewOptions = { actor, input, customBlocks: [chartBlock] };
  element.controller = editor;
  const pane = element.closest(".pane")!;
  for (const control of pane.querySelectorAll<HTMLElement & { controller: Editor | null }>("molat-toolbar, molat-bubble-menu, molat-slash-menu, molat-link-popover")) {
    control.controller = editor;
  }
  // The slash menu offers "Chart" (a sample CSV drawn as a chart).
  pane.querySelector<MolatSlashMenu>("molat-slash-menu")!.blocks = [chartBlock];
  const comments = memoryBackend.backend({ actor }).comments!;
  for (const control of pane.querySelectorAll<MolatCommentPopover | MolatCommentPanel>("molat-comment-popover, molat-comment-panel")) {
    control.controller = editor;
    control.store = comments;
    control.documentId = documentId;
  }
  return editor;
}

const ydocA = new Y.Doc();
const ydocB = new Y.Doc();
seed(ydocA, welcome);
connect(ydocA, ydocB);

window.molatDemo = {
  a: mountPane("pane-a", ydocA, { kind: "user", id: "ana" }),
  b: mountPane("pane-b", ydocB, { kind: "user", id: "ben" }),
};
document.getElementById("mode")!.textContent = document.querySelector<MolatEditor>("#pane-a")!.view?.inputMode ?? "";
