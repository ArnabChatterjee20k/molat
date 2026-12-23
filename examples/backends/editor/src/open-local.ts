// Local only: the document lives in this browser, in step between its tabs. No server is ever asked for anything.
import type { Identity } from "@molat/backend";
import { createEditor, type Doc, type Editor } from "@molat/engine";
import { OfflineProvider } from "@molat/offline";
import { bindEditor, readDoc } from "@molat/sync";
import * as Y from "yjs";
import { hasContent, writeStarter } from "./starter.ts";

export interface LocalOptions {
  /** What a new document starts with. Give its blocks fixed ids. */
  readonly starter: Doc;
}

export interface LocalDocument {
  readonly editor: Editor;
  /** Set when the document can't be kept in this browser, for example with storage turned off. */
  readonly error: { readonly code: string; readonly message: string } | null;
  onChange(listener: () => void): () => void;
  /** Resolves once the last edit is stored. */
  close(): Promise<void>;
}

export async function openLocal(identity: Identity, documentId: string, options: LocalOptions): Promise<LocalDocument> {
  const ydoc = new Y.Doc();
  // Without a `url`, the provider only keeps the document in IndexedDB and tells the other tabs.
  const provider = new OfflineProvider({ documentId, doc: ydoc });
  await provider.whenLoaded;
  if (!hasContent(ydoc)) writeStarter(ydoc, options.starter);
  const editor = createEditor({ doc: readDoc(ydoc), actor: identity.actor });
  const binding = bindEditor(ydoc, editor, { canWrite: true });
  return {
    editor,
    get error() {
      return provider.error;
    },
    onChange: (listener) => provider.onChange(listener),
    async close() {
      binding.destroy();
      await provider.destroy();
      ydoc.destroy();
    },
  };
}
