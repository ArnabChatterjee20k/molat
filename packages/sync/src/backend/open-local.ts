// Local only: the document lives in this browser, in step between its tabs. No server is ever asked for anything.
import { defaultTimeoutMs, type Identity } from "@molat/backend";
import { createEditor, type Doc, type Editor } from "@molat/engine";
import { OfflineProvider } from "@molat/offline";
import * as Y from "yjs";
import { bindEditor } from "../bind-editor.ts";
import { readDoc } from "../read-doc.ts";
import { answerWithin, DocumentError, storageErrorOf } from "./document-error.ts";
import { emptyDocument, hasContent, writeStarter } from "./starter.ts";

export interface LocalOptions {
  /** What a new document starts with. Give its blocks fixed ids. Default: an empty paragraph. */
  readonly starter?: Doc;
}

export interface LocalDocument {
  readonly kind: "local";
  readonly editor: Editor;
  /** Nobody else decides who may edit it. */
  readonly isReadOnly: false;
  /** Set when the document can't be kept in this browser, for example with storage turned off. */
  readonly error: DocumentError | null;
  onChange(listener: () => void): () => void;
  /** Resolves once the last edit is stored. Rejects with a `DocumentError` when this browser couldn't keep it. */
  close(): Promise<void>;
}

export async function openLocal(identity: Identity, documentId: string, options: LocalOptions = {}): Promise<LocalDocument> {
  const ydoc = new Y.Doc();
  // Without a `url`, the provider only keeps the document in IndexedDB and tells the other tabs.
  const provider = new OfflineProvider({ documentId, doc: ydoc });
  await provider.whenLoaded;
  if (!hasContent(ydoc)) writeStarter(ydoc, options.starter ?? emptyDocument);
  const editor = createEditor({ doc: readDoc(ydoc), actor: identity.actor });
  const binding = bindEditor(ydoc, editor, { canWrite: true });
  let hasEdits = false;
  const stopListening = editor.subscribe((change) => {
    if (change.docChanged) hasEdits = true;
  });
  let closing: Promise<void> | undefined;
  return {
    kind: "local",
    editor,
    isReadOnly: false,
    get error() {
      return provider.error && storageErrorOf(provider.error);
    },
    onChange: (listener) => provider.onChange(listener),
    close: () => (closing ??= close()),
  };

  async function close(): Promise<void> {
    stopListening();
    binding.destroy();
    try {
      await answerWithin(defaultTimeoutMs, provider.destroy());
    } catch (error) {
      throw new DocumentError("storage-unavailable", "this browser didn't keep the last edits in time", { cause: error });
    } finally {
      ydoc.destroy();
    }
    if (hasEdits && provider.error) throw storageErrorOf(provider.error);
  }
}
