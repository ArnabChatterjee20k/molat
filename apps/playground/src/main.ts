// The demo: two <molat-editor> panes on the real engine, each with its own Y.Doc, kept in step
// by passing every Yjs update straight to the other copy (what a server would relay).
import "./register-service-worker.ts";
import "@molat/elements";
import "@molat/elements/styles.css";
import { chartBlock } from "@molat/charts";
import type { MolatCommentPanel, MolatCommentPopover } from "@molat/elements";
import { createMolatAssetStore } from "@molat/backend-molat";
import { createMemoryBackend } from "@molat/backend-conformance/memory";
import { startStreamSession, type MolatEditor, type MolatSlashMenu, type MolatStreamStatus, type MolatSyncStatus, type SyncStatusSource, type SyncStatusValue } from "@molat/elements";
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

// The link to Molat Writer. A static build serves the writer next to the playground (../writer/); `npm run dev` serves it on its own port.
if ((import.meta as { env?: { DEV?: boolean } }).env?.DEV) {
  const liveDemo = document.getElementById("live-demo") as HTMLAnchorElement | null;
  if (liveDemo) liveDemo.href = `${location.protocol}//${location.hostname}:5198/`;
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

// With `#token=<token for playground-welcome>` in the address, images chosen or pasted are uploaded to molat-server
// (proxied at /assets by the dev and preview servers) and inserted. Without it the Image popover takes a link only.
const serverToken = new URLSearchParams(location.hash.slice(1)).get("token");
const assets = serverToken === null ? null : createMolatAssetStore({ url: location.origin, identity: { actor: { kind: "user", id: "playground" }, token: async () => serverToken } });

const input = (new URLSearchParams(location.search).get("input") as InputMode | null) ?? "auto";

/** Shows `ydoc` in the `<molat-editor>` with this id, edited as `actor`, and keeps the two in step. */
function mountPane(id: string, ydoc: Y.Doc, actor: Actor): Editor {
  const element = document.getElementById(id) as MolatEditor;
  const editor = createEditor({ doc: readDoc(ydoc), actor, blocks: [chartBlock] });
  bindEditor(ydoc, editor, { canWrite: true });
  element.viewOptions = { actor, input, customBlocks: [chartBlock] };
  element.controller = editor;
  element.assets = assets;
  element.documentId = documentId;
  const pane = element.closest(".pane")!;
  for (const control of pane.querySelectorAll<HTMLElement & { controller: Editor | null }>("molat-toolbar, molat-bubble-menu, molat-slash-menu, molat-link-popover, molat-table-menu, molat-chart-panel")) {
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

/** Stands in for an OfflineProvider on Ana's copy: while "offline", her edits are only counted. */
class DemoSyncSource implements SyncStatusSource {
  status: SyncStatusValue = "synced";
  pendingChanges = 0;
  lastSyncedAt: number | null = Date.now();
  error = null;
  #listeners = new Set<() => void>();

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  update(patch: Partial<Pick<DemoSyncSource, "status" | "pendingChanges" | "lastSyncedAt">>): void {
    Object.assign(this, patch);
    for (const listener of [...this.#listeners]) listener();
  }
}

const syncSource = new DemoSyncSource();
const syncToggle = document.getElementById("sync-toggle") as HTMLButtonElement;
(document.getElementById("sync-status") as MolatSyncStatus).provider = syncSource;
ydocA.on("update", (_update: Uint8Array, origin: unknown) => {
  if (origin === fromPeer) return;
  if (syncSource.status === "offline") syncSource.update({ pendingChanges: syncSource.pendingChanges + 1 });
});
let syncedTimer: ReturnType<typeof setTimeout> | undefined;
syncToggle.addEventListener("click", () => {
  // A click that comes before the last "synced" has fired cancels it.
  clearTimeout(syncedTimer);
  if (syncSource.status === "offline") {
    syncToggle.textContent = "Go offline";
    syncSource.update({ status: "syncing" });
    syncedTimer = setTimeout(() => syncSource.update({ status: "synced", pendingChanges: 0, lastSyncedAt: Date.now() }), 800);
  } else {
    syncToggle.textContent = "Go online";
    syncSource.update({ status: "offline" });
  }
});

// "Stream sample answer": a made-up model answer arrives in small pieces and joins the document block
// by block, after the caret's block. No network. Cancel (or Escape) removes it; one undo removes it too.
const sampleAnswer = [
  "## Sample answer",
  "",
  "Here is a short plan with **bold** words:",
  "",
  "- Gather notes",
  "  - From the team",
  "  - From last week",
  "- Write the draft",
  "",
  "1. Review",
  "2. Publish",
  "",
  "| Task | Owner |",
  "| --- | --- |",
  "| Draft | Ana |",
  "| Review | Ben |",
  "",
  "```ts",
  "const done = true;",
  "```",
  "",
  "That is all.",
  "",
].join("\n");

async function* fakeModelStream(text: string): AsyncGenerator<string> {
  for (let from = 0; from < text.length; from += 6) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    yield text.slice(from, from + 6);
  }
}

const status = document.getElementById("stream-status-a") as MolatStreamStatus;
status.controller = window.molatDemo.a;
document.getElementById("stream-sample")!.addEventListener("click", () => {
  const editor = window.molatDemo.a;
  const started = startStreamSession({ controller: editor, schema: editor.schema.spec });
  if (!started.ok) return;
  status.session = started.value;
  void started.value.consume(fakeModelStream(sampleAnswer));
});
