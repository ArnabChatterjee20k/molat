// A document kept in this browser by @molat/offline, in a page the service worker keeps available offline.
import { readPastedHtml, readPastedText } from "@molat/elements/paste-html";
import { createEditor, isTextRun, type Editor } from "@molat/engine";
import { OfflineProvider } from "@molat/offline";
import { bindEditor, bindYDoc, readDoc } from "@molat/sync";
import { mountView, type InputMode } from "@molat/view";
import * as Y from "yjs";
import "./register-service-worker.ts";

declare global {
  interface Window {
    /** Set once the stored document is loaded and shown; for e2e tests and the console. */
    molatOffline: { editor: Editor; provider: OfflineProvider; text(): string };
  }
}

async function open(): Promise<void> {
  const ydoc = new Y.Doc();
  const provider = new OfflineProvider({ documentId: "playground-offline", doc: ydoc });
  await provider.whenLoaded;

  // The first visit starts from one paragraph; later visits show what was stored.
  if (readDoc(ydoc).blocks.length === 0) {
    const writer = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
    writer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "note", type: "paragraph", content: [{ text: "Offline note" }] } }]);
    writer.destroy();
  }

  const editor = createEditor({ doc: readDoc(ydoc) });
  const binding = bindEditor(ydoc, editor, { canWrite: true });
  provider.onChange(() => {
    if (provider.isReadOnly) binding.setCanWrite(false);
  });
  const input = (new URLSearchParams(location.search).get("input") as InputMode | null) ?? "auto";
  // The headless editor can't measure or focus, so the view does.
  const controller = Object.assign(editor, { rectOf: (target: Parameters<Editor["rectOf"]>[0]) => view.rectOf(target), focus: () => view.focus() });
  const view = mountView(document.getElementById("editor")!, controller, { input, readPastedHtml: (html) => readPastedHtml(html), readPastedText: (text) => readPastedText(text) });
  const text = (): string => editor.doc.blocks.map((block) => (block.content ?? []).map((inline) => (isTextRun(inline) ? inline.text : "")).join("")).join("\n");
  window.molatOffline = { editor, provider, text };
}

void open();
