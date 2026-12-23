// One call from a Backend to a working <molat-editor>. The element is described by what this file uses of it, so this
// package needs no UI.
import type { AssetStore, Backend } from "@molat/backend";
import type { EditorController } from "@molat/engine";
import { backendErrorOf } from "./document-error.ts";
import { openLocal, type LocalDocument } from "./open-local.ts";
import { openRealtime, type RealtimeDocument, type RealtimeOptions } from "./open-realtime.ts";
import { openSaved, type SavedDocument, type SavedOptions } from "./open-saved.ts";
import type { DocumentPeer } from "./peers.ts";

/** What `<molat-editor>` is to `connectBackend`. */
interface EditorElement {
  controller: EditorController | null;
  get isLocked(): boolean;
  set isLocked(isLocked: boolean);
  assets: Pick<AssetStore, "upload"> | null;
  documentId: string;
  /** The other people it draws in the text. */
  get peers(): readonly object[];
  set peers(peers: readonly DocumentPeer[]);
}

export type ConnectOptions = RealtimeOptions & SavedOptions;

/** `kind` says which contract the document went through: `updates`, `documents`, or none, so only this browser has it. */
export type ConnectedDocument = RealtimeDocument | SavedDocument | LocalDocument;

/** The document each element shows, by how to take it off again. */
const shown = new WeakMap<EditorElement, () => void>();
/** The last call for each element: when a page asks for another document before the first is there, the last one wins. */
const lastCalls = new WeakMap<EditorElement, symbol>();

/**
 * Opens a document and shows it in `element`: in realtime with `backend.updates`, else loaded and saved with
 * `backend.documents`, else kept in this browser only. People can't edit it while the backend takes no edits from them,
 * whatever the element's `readOnly` says; `readOnly` stays the page's own choice. Images are uploaded to `backend.assets`.
 *
 * Rejects with a `DocumentError` when the document can't be opened; the element is then as it was.
 * `close()` empties the element, unless another document has been connected to it since. It rejects with a
 * `DocumentError` when the last edits could not be saved.
 */
export async function connectBackend(backend: Backend, documentId: string, element: EditorElement, options: ConnectOptions = {}): Promise<ConnectedDocument> {
  const call = Symbol(documentId);
  lastCalls.set(element, call);
  const opened = await open(backend, documentId, options).catch((error: unknown) => {
    throw backendErrorOf(error, "no-access");
  });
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

async function open(backend: Backend, documentId: string, options: ConnectOptions): Promise<ConnectedDocument> {
  if (backend.updates) return openRealtime(backend, documentId, options);
  if (backend.documents) return openSaved(backend, documentId, options);
  return openLocal(backend.identity, documentId, options);
}

/** Returns how to take the document off again, which gives the element back what the page had set on it. */
function show(opened: ConnectedDocument, documentId: string, element: EditorElement, assets: AssetStore | undefined): () => void {
  const before = { assets: element.assets, documentId: element.documentId };
  const lock = (): void => {
    if (element.isLocked !== opened.isReadOnly) element.isLocked = opened.isReadOnly;
  };
  // Before the text is there, so it is never editable for a moment.
  lock();
  if (assets) element.assets = assets;
  element.documentId = documentId;
  element.controller = opened.editor;
  const stopFollowing = opened.onChange(lock);
  const stopShowingPeers = opened.kind === "realtime" ? showPeers(opened, element) : undefined;

  return () => {
    stopFollowing();
    stopShowingPeers?.();
    if (element.controller === opened.editor) element.controller = null;
    element.isLocked = false;
    if (assets && element.assets === assets) element.assets = before.assets;
    if (element.documentId === documentId) element.documentId = before.documentId;
  };
}

/** Draws the others' carets, also again after an edit: someone's caret can arrive before the text it is in. */
function showPeers(opened: RealtimeDocument, element: EditorElement): () => void {
  const show = (): void => void (element.peers = opened.peers);
  const stops = [opened.onChange(show), opened.editor.subscribe(show)];
  show();
  return () => {
    for (const stop of stops) stop();
    element.peers = [];
  };
}
