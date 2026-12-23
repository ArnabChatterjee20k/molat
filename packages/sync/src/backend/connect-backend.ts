// One call from a Backend to a working <molat-editor>. The element is described by what this file uses of it, so this
// package needs no UI.
import type { AssetStore, Backend } from "@molat/backend";
import type { EditorController } from "@molat/engine";
import { openCollaborative, type CollaborativeDocument, type CollaborativeOptions } from "./open-collaborative.ts";
import { openLocal, type LocalDocument } from "./open-local.ts";
import { openSaved, type SavedDocument, type SavedOptions } from "./open-saved.ts";
import type { PeerCaret } from "./peers.ts";

/** What `<molat-editor>` is to `connectBackend`. */
export interface BackendEditorElement {
  controller: EditorController | null;
  get readOnly(): boolean;
  set readOnly(isReadOnly: boolean);
  assets: Pick<AssetStore, "upload"> | null;
  documentId: string;
  /** The other people it draws in the text. */
  get peers(): readonly object[];
  set peers(peers: readonly PeerCaret[]);
}

export type ConnectOptions = CollaborativeOptions & SavedOptions;

/** `kind` says which contract the document went through: `updates`, `documents`, or none, so only this browser has it. */
export type ConnectedDocument = CollaborativeDocument | SavedDocument | LocalDocument;

/** The document each element shows, by how to take it off again. */
const shown = new WeakMap<BackendEditorElement, () => void>();
/** The last call for each element: when a page asks for another document before the first is there, the last one wins. */
const lastCalls = new WeakMap<BackendEditorElement, symbol>();

/**
 * Opens a document and shows it in `element`: in realtime with `backend.updates`, else loaded and saved with
 * `backend.documents`, else kept in this browser only. The element is read-only whenever the backend takes no edits
 * from this user, and uploads images to `backend.assets`.
 *
 * Rejects with the backend's `BackendError` when the document can't be opened; the element is then as it was.
 * `close()` empties the element, unless another document has been connected to it since.
 */
export async function connectBackend(backend: Backend, documentId: string, element: BackendEditorElement, options: ConnectOptions = {}): Promise<ConnectedDocument> {
  const call = Symbol(documentId);
  lastCalls.set(element, call);
  const opened = await open(backend, documentId, options);
  if (lastCalls.get(element) !== call) return opened;

  shown.get(element)?.();
  const takeOff = show(opened, documentId, element, backend.assets);
  shown.set(element, takeOff);
  const close = opened.close;
  opened.close = () => {
    if (shown.get(element) === takeOff) {
      shown.delete(element);
      takeOff();
    }
    return close();
  };
  return opened;
}

function open(backend: Backend, documentId: string, options: ConnectOptions): Promise<ConnectedDocument> {
  if (backend.updates) return openCollaborative(backend, documentId, options);
  if (backend.documents) return openSaved(backend, documentId, options);
  return openLocal(backend.identity, documentId, options);
}

/** Returns how to take the document off again, which gives the element back what the page had set on it. */
function show(opened: ConnectedDocument, documentId: string, element: BackendEditorElement, assets: AssetStore | undefined): () => void {
  const before = { assets: element.assets, documentId: element.documentId };
  let isLocked = false;
  let wasReadOnly = false;

  /** Locks the element while there is no write access, and afterwards leaves it as the page had it. */
  function lock(shouldLock: boolean): void {
    if (shouldLock === isLocked) return;
    isLocked = shouldLock;
    if (shouldLock) wasReadOnly = element.readOnly;
    element.readOnly = shouldLock || wasReadOnly;
  }

  // Before the text is there, so it is never editable for a moment.
  lock(opened.isReadOnly);
  if (assets) element.assets = assets;
  element.documentId = documentId;
  element.controller = opened.editor;
  const stopFollowing = opened.onChange(() => lock(opened.isReadOnly));
  const stopShowingPeers = opened.kind === "realtime" ? showPeers(opened, element) : undefined;

  return () => {
    stopFollowing();
    stopShowingPeers?.();
    if (element.controller === opened.editor) element.controller = null;
    lock(false);
    if (assets && element.assets === assets) element.assets = before.assets;
    if (element.documentId === documentId) element.documentId = before.documentId;
  };
}

/** Draws the others' carets, also again after an edit: someone's caret can arrive before the text it is in. */
function showPeers(opened: CollaborativeDocument, element: BackendEditorElement): () => void {
  const show = (): void => void (element.peers = opened.peers);
  const stops = [opened.onChange(show), opened.editor.subscribe(show)];
  show();
  return () => {
    for (const stop of stops) stop();
    element.peers = [];
  };
}
