// The demo: two <molat-editor> panes on the real engine, each with its own Y.Doc, kept in step
// by passing every Yjs update straight to the other copy (what a server would relay) until Ana goes offline.
import "./register-service-worker.ts";
import "@molat/elements/editing";
import "@molat/elements/styles.css";
import { chartBlock } from "@molat/charts";
import type { MolatCommentPanel, MolatCommentPopover } from "@molat/elements";
import type { AssetStore, CommentStore } from "@molat/backend";
import { createMemoryBackend } from "@molat/backend/memory";
import type { MolatEditor, MolatMentionMenu, MolatSlashMenu, MolatStreamStatus, MolatSyncStatus, Person, SyncStatusSource } from "@molat/elements";
import { createEditor, type Actor, type Doc, type Editor } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc, type YDocBinding } from "@molat/sync";
import type { InputMode } from "@molat/view";
import * as Y from "yjs";
import { CopyConnection } from "../../landing-demo/src/copy-connection.ts";
import type { FileFormat } from "./document-file.ts";
import { OfflineComments } from "./offline-comments.ts";
import { makeFile } from "./save-file.ts";
import { shareCarets } from "./shared-carets.ts";
import { bringsSuggestion } from "./suggestion-arrival.ts";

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

// Shown at `./?media`, so the page everyone opens first stays short.
const media: Doc["blocks"] = [
  { id: "clip", type: "video_player", attrs: { src: "./dusk.webm", name: "Dusk", caption: "A video plays when you press play, never before." } },
  { id: "sound", type: "audio_player", attrs: { src: "./chime.mp3", name: "Chime" } },
  { id: "list", type: "file_download", attrs: { src: "./packing-list.txt", name: "Packing list.txt", size: 71 } },
];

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
    { id: "note", type: "callout", attrs: { tone: "tip" }, children: [{ id: "note-text", type: "paragraph", content: [{ text: "This is a callout. Click in it, then use the button in its corner to change its style." }] }] },
    { id: "code", type: "code_block", attrs: { language: "typescript" }, content: [{ text: '// Click in the code to change its language.\nconst greet = (name: string) => `Hello, ${name}!`;\ngreet("Molat");' }] },
    { id: "equation", type: "math_block", attrs: { tex: "\\int_{-\\infty}^{\\infty} e^{-x^2} \\, dx = \\sqrt{\\pi}" } },
    { id: "equation-text", type: "paragraph", content: [{ text: "Click an equation to edit it, in a line of text too: " }, { type: "math", attrs: { tex: "E = mc^2" } }, { text: "." }] },
    { id: "contents", type: "table_of_contents" },
    {
      id: "more",
      type: "toggle",
      children: [
        { id: "more-title", type: "paragraph", content: [{ text: "This is a toggle. Press the arrow to see what is under it." }] },
        { id: "more-text", type: "paragraph", content: [{ text: "Each person opens and closes it for themselves. Type /toggle to make one." }] },
      ],
    },
    { id: "photo", type: "image", attrs: { src: "./hills.svg", alt: "Green hills under a low sun", width: 320, height: 180, align: "center", caption: "Click the picture to resize it, align it or change this caption." } },
    ...(new URLSearchParams(location.search).has("media") ? media : []),
    { id: "end", type: "paragraph", content: [] },
    {
      id: "sides",
      type: "column_layout",
      children: [
        { id: "side-left", type: "layout_column", children: [{ id: "side-left-text", type: "paragraph", content: [{ text: "Two columns keep things side by side." }] }] },
        { id: "side-right", type: "layout_column", children: [{ id: "side-right-text", type: "paragraph", content: [{ text: "Type /columns to make some. In a narrow window they stack." }] }] },
      ],
    },
    { id: "last", type: "paragraph", content: [] },
  ],
};

/** Writes the starting document into an empty Y.Doc. */
function seed(ydoc: Y.Doc, doc: Doc): void {
  const writer = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  writer.applyOperations(doc.blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })));
  writer.destroy();
}

/** The comment threads of the demo document. Both panes read and write the same threads, each as its own person. */
const memoryBackend = createMemoryBackend();
const documentId = "playground-welcome";

// With `#token=<token for playground-welcome>` in the address, images, videos, sounds and files are uploaded to molat-server
// (proxied at /assets by the dev and preview servers) and inserted. Without it they take a link only.
const serverToken = new URLSearchParams(location.hash.slice(1)).get("token");
/** molat-server's store of files. Its code is loaded with the first upload: most visits have no server. */
const loadAssets = async () => (await import("@molat/backend-molat")).createMolatAssetStore({ url: location.origin, identity: { actor: { kind: "user", id: "playground" }, token: async () => serverToken! } });
const assets: AssetStore | null = serverToken === null ? null : { upload: async (...file) => (await loadAssets()).upload(...file), remove: async (...file) => (await loadAssets()).remove?.(...file) };

/** A made-up picture: a plain square of one color, so nothing is loaded from elsewhere. */
function picture(color: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 8;
  const context = canvas.getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, 8, 8);
  return canvas.toDataURL("image/png");
}

/** The people "@" offers in both panes. */
const samplePeople: readonly Person[] = [
  { id: "ana", label: "Ana Pereira", description: "Design" },
  { id: "ben", label: "Ben Okafor", description: "Engineering" },
  { id: "chitra", label: "Chitra Nair", description: "Product", avatar: picture("#7c5cff") },
  { id: "jose", label: "José Martín", description: "Support" },
  { id: "mei", label: "Mei Lin", description: "Engineering", avatar: picture("#12a37f") },
];

const input = (new URLSearchParams(location.search).get("input") as InputMode | null) ?? "auto";

/** What the two people are called. */
const names = new Map([["ana", "Ana"], ["ben", "Ben"]]);

/** Shows `ydoc` in the `<molat-editor>` with this id, edited as `actor`, and keeps the two in step. */
function mountPane(id: string, ydoc: Y.Doc, actor: Actor, comments: CommentStore): { editor: Editor; binding: YDocBinding } {
  const element = document.getElementById(id) as MolatEditor;
  const editor = createEditor({ doc: readDoc(ydoc), actor, blocks: [chartBlock] });
  const binding = bindEditor(ydoc, editor, { canWrite: true });
  element.viewOptions = { actor, input, customBlocks: [chartBlock] };
  element.controller = editor;
  element.assets = assets;
  element.documentId = documentId;
  element.authorNames = (author) => names.get(author.id);
  const pane = element.closest(".pane")!;
  for (const control of pane.querySelectorAll<HTMLElement & { controller: Editor | null }>("molat-toolbar, molat-find-bar, molat-bubble-menu, molat-slash-menu, molat-emoji-menu, molat-mention-menu, molat-link-popover, molat-table-menu, molat-block-menu, molat-math-popover, molat-chart-panel, molat-suggestion-card, molat-suggestions-panel")) {
    control.controller = editor;
  }
  // Typing "@" lists these people. An app would pass a function that asks its server instead.
  pane.querySelector<MolatMentionMenu>("molat-mention-menu")!.people = samplePeople;
  // The slash menu offers "Chart" (a sample CSV drawn as a chart).
  pane.querySelector<MolatSlashMenu>("molat-slash-menu")!.blocks = [chartBlock];
  for (const control of pane.querySelectorAll<MolatCommentPopover | MolatCommentPanel>("molat-comment-popover, molat-comment-panel")) {
    control.controller = editor;
    control.store = comments;
    control.documentId = documentId;
  }
  // The card and the panel that accept or reject suggestions are loaded with the first one: the page doesn't need them to open.
  const stop = editor.subscribe(({ transaction }) => {
    if (transaction.ops.some(bringsSuggestion)) import("@molat/elements").then(stop, () => console.error("The suggestions panel could not be loaded. The next suggestion tries again."));
  });
  return { editor, binding };
}

const ydocA = new Y.Doc();
const ydocB = new Y.Doc();
seed(ydocA, welcome);
const connection = new CopyConnection(ydocA, ydocB, { isAfterPaint: true });

const ana: Actor = { kind: "user", id: "ana" };
const ben: Actor = { kind: "user", id: "ben" };
const anaComments = new OfflineComments(memoryBackend.backend({ actor: ana }).comments!, documentId, ana, connection);

const paneA = mountPane("pane-a", ydocA, ana, anaComments);
const paneB = mountPane("pane-b", ydocB, ben, memoryBackend.backend({ actor: ben }).comments!);
window.molatDemo = { a: paneA.editor, b: paneB.editor };
// Each pane shows where the other person is, by name.
shareCarets(
  { ...paneA, ydoc: ydocA, name: "Ana", element: document.querySelector<MolatEditor>("#pane-a")! },
  { ...paneB, ydoc: ydocB, name: "Ben", element: document.querySelector<MolatEditor>("#pane-b")! },
  connection,
);
document.getElementById("mode")!.textContent = document.querySelector<MolatEditor>("#pane-a")!.view?.inputMode ?? "";

/** What Ana's badge shows: the connection between the two copies, as an OfflineProvider would report it. */
const syncSource: SyncStatusSource & { lastSyncedAt: number } = {
  get status() {
    if (!connection.isOnline) return "offline";
    return anaComments.waitingCount > 0 ? "syncing" : "synced";
  },
  get pendingChanges() {
    return connection.waitingIn(ydocA) + anaComments.waitingCount;
  },
  lastSyncedAt: Date.now(),
  error: null,
  onChange: (listener) => {
    const stops = [connection.onChange(listener), anaComments.onWaitingChange(listener)];
    return () => stops.forEach((stop) => stop());
  },
};
// Ana's pane can be made read-only: Ben's edits still show in it.
const readOnlyToggle = document.getElementById("read-only-toggle") as HTMLInputElement;
const showReadOnly = () => {
  document.querySelector<MolatEditor>("#pane-a")!.readOnly = readOnlyToggle.checked;
  (document.getElementById("open-odt") as HTMLButtonElement).disabled = readOnlyToggle.checked;
};
readOnlyToggle.addEventListener("change", showReadOnly);
// A browser can bring the box back checked after a reload.
showReadOnly();

const syncToggle = document.getElementById("sync-toggle") as HTMLButtonElement;
const waiting = document.getElementById("waiting-changes")!;
syncSource.onChange(() => {
  const { status, pendingChanges } = syncSource;
  if (status === "synced") syncSource.lastSyncedAt = Date.now();
  syncToggle.textContent = connection.isOnline ? "Go offline" : "Go online";
  waiting.hidden = connection.isOnline;
  waiting.textContent = `${pendingChanges} ${pendingChanges === 1 ? "change" : "changes"} waiting`;
});
(document.getElementById("sync-status") as MolatSyncStatus).provider = syncSource;
syncToggle.addEventListener("click", () => {
  if (connection.isOnline) connection.goOffline();
  else connection.goOnline();
});

const status = document.getElementById("stream-status-a") as MolatStreamStatus;
status.controller = window.molatDemo.a;
// "Stream sample answer". What reads its Markdown is loaded with the first one: the page doesn't need it to open.
let isAnswerLoading = false;
document.getElementById("stream-sample")!.addEventListener("click", async () => {
  if (isAnswerLoading) return;
  isAnswerLoading = true;
  const pageStatus = document.getElementById("file-status")!;
  try {
    const { streamSampleAnswer } = await import("./sample-answer.ts");
    status.session = streamSampleAnswer(window.molatDemo.a) ?? status.session;
    pageStatus.textContent = "";
  } catch (error) {
    console.error(error);
    pageStatus.textContent = "The sample answer could not be loaded. Try again.";
  }
  isAnswerLoading = false;
});

// What makes the files is loaded when one is asked for: the page doesn't need it to open.
const downloadMenu = document.getElementById("download-menu")!;
downloadMenu.addEventListener("action", (event) => {
  const format = (event as CustomEvent<{ value: FileFormat }>).detail.value;
  void makeFile(`document.${format}`, async () => (await import("./document-file.ts")).documentFile(format, window.molatDemo.a.doc));
});
// No animation from the keyboard.
const downloadChoices = downloadMenu.querySelector("ui-menu-content")!;
for (const type of ["pointerdown", "keydown"]) for (const part of [downloadMenu, downloadChoices]) part.addEventListener(type, () => downloadChoices.toggleAttribute("data-molat-instant", type === "keydown"), { capture: true });

// "Open ODT": the file's document takes the place of this one, as one edit of Ana's: Ben sees it, and one undo brings the old one back.
const odtFile = document.getElementById("odt-file") as HTMLInputElement;
const fileStatus = document.getElementById("file-status")!;
document.getElementById("open-odt")!.addEventListener("click", () => odtFile.click());
odtFile.addEventListener("change", async () => {
  const file = odtFile.files?.[0];
  // Emptied, so choosing the same file again opens it again.
  odtFile.value = "";
  if (!file) return;
  fileStatus.textContent = `Opening ${file.name}…`;
  try {
    const { openOdt } = await import("./document-file.ts");
    fileStatus.textContent = await openOdt(file, window.molatDemo.a, () => !readOnlyToggle.checked);
  } catch {
    fileStatus.textContent = `${file.name} could not be opened.`;
  }
});
