// Save and load, no realtime: an editor on a DocumentStore. The rules it follows are in docs/backend/document-store.md.
import { BackendError, isBackendError, recoveryFor, type Backend } from "@molat/backend";
import { createEditor, type Doc, type Editor } from "@molat/engine";
import { emptyDocument } from "./starter.ts";

export interface SavedOptions {
  /** What a document that doesn't exist yet starts with. It is stored on the first edit. Default: an empty paragraph. */
  readonly starter?: Doc;
  /** How long after an edit it is saved. Default 1 s. */
  readonly saveAfterMs?: number;
}

/**
 * - `saved`: the backend has everything.
 * - `unsaved`: an edit waits to be saved, or is being saved.
 * - `waiting`: a save failed for a reason that passes (`error`); it is tried again by itself.
 * - `stopped`: a save was refused (`error`). The next edit, or `save()`, tries again.
 */
export type SaveStatus = "saved" | "unsaved" | "waiting" | "stopped";

export interface SavedDocument {
  readonly kind: "saved";
  readonly editor: Editor;
  /** This user may not save, so the editor should be read-only: `connectBackend` does that, and otherwise set `readOnly` on `<molat-editor>`. */
  readonly isReadOnly: boolean;
  readonly status: SaveStatus;
  readonly error: BackendError | null;
  /**
   * Someone else saved this document first, so nothing here overwrites it. This version is kept as the document
   * `draftId`, and further edits go there; with no `draftId` it is only in this page, so warn before it closes.
   * Let the user choose: open the document again to see theirs, or `replaceTheirs()`.
   */
  readonly conflict: { readonly draftId: string | null } | null;
  onChange(listener: () => void): () => void;
  /** Saves everything typed before the call. If a save fails, `status` is not `saved`: look at it before leaving. */
  save(): Promise<void>;
  /** The user's explicit choice after a conflict: this version replaces the one saved meanwhile. Rejects when it can't be reached. */
  replaceTheirs(): Promise<void>;
  /** Saves what isn't saved yet, then stops. If that save fails, the edits are lost: to ask the user first, call `save()` and check `status`. */
  close(): Promise<void>;
}

export async function openSaved(backend: Backend, documentId: string, options: SavedOptions = {}): Promise<SavedDocument> {
  const store = backend.documents;
  if (!store) throw new TypeError("openSaved needs backend.documents");
  const saveAfterMs = options.saveAfterMs ?? 1000;
  const loaded = await store.load(documentId);
  const isReadOnly = loaded?.isReadOnly === true;
  const editor = createEditor({ doc: loaded?.doc ?? options.starter ?? emptyDocument, actor: backend.identity.actor });
  // Shows cells an outside merge hid. It is stored with the first edit.
  if (!isReadOnly) editor.repairTables();

  // Where saves go: this document, or after a conflict its draft.
  let target: { documentId: string; version: string | null } = { documentId, version: loaded?.version ?? null };
  let savedDoc: Doc | null = editor.doc;
  // Sent without an answer, so the backend may have it all the same: sent again until there is one, before newer edits.
  let unanswered: Doc | null = null;
  let error: BackendError | null = null;
  let conflict: { draftId: string | null } | null = null;
  let isClosed = false;
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };

  function saveIn(ms: number): void {
    clearTimeout(timer);
    if (!isClosed) timer = setTimeout(() => void save(), ms);
  }

  /** Nothing is saved after a conflict without a draft, until the user chooses. */
  const isHeld = (): boolean => isReadOnly || conflict?.draftId === null;

  function isWaiting(): boolean {
    const recovery = error && recoveryFor(error.kind);
    return recovery === "reconnect" || recovery === "back-off";
  }

  /** One at a time: whatever changes where or what is saved waits for the save before it. */
  async function inTurn(task: () => Promise<void>): Promise<void> {
    while (saving) await saving.catch(() => {});
    saving = task().finally(() => {
      saving = undefined;
      notify();
    });
    await saving;
  }

  function save(): Promise<void> {
    return inTurn(async () => {
      const isTwoSaves = unanswered !== null;
      await saveOnce();
      // The unanswered version went first; the edits after it go now.
      if (isTwoSaves && !error) await saveOnce();
    });
  }

  async function saveOnce(): Promise<void> {
    clearTimeout(timer);
    if (isClosed || isHeld() || savedDoc === editor.doc) return;
    const doc = unanswered ?? editor.doc;
    try {
      try {
        const { version } = await store!.save(target.documentId, doc, target.version);
        noteSaved(doc, version);
      } catch (cause) {
        if (!isBackendError(cause) || cause.kind !== "conflict") throw cause;
        await settleConflict(doc);
      }
      error = null;
      retries = 0;
      if (savedDoc !== editor.doc) saveIn(saveAfterMs);
    } catch (cause) {
      error = isBackendError(cause) ? cause : new BackendError("invalid", "the save failed", { cause });
      unanswered = isWaiting() ? doc : null;
      if (isWaiting()) saveIn(Math.max(error.retryAfterMs ?? 0, Math.min(30_000, 1000 * 2 ** retries++)));
    }
  }

  function noteSaved(doc: Doc, version: string): void {
    target = { ...target, version };
    savedDoc = doc;
    unanswered = null;
  }

  async function settleConflict(doc: Doc): Promise<void> {
    const current = await store!.load(target.documentId);
    // Our own earlier save, whose answer never came: go on from it.
    if (current && unanswered && JSON.stringify(current.doc) === JSON.stringify(unanswered)) {
      noteSaved(doc, current.version);
      return;
    }
    if (!store!.create) {
      conflict = { draftId: null };
      return;
    }
    const draft = await store!.create(doc);
    target = { documentId: draft.documentId, version: null };
    conflict = { draftId: draft.documentId };
    noteSaved(doc, draft.version);
  }

  const stopListening = editor.subscribe((change) => {
    if (!change.docChanged || isHeld()) return;
    // While a failed save waits, it takes this edit along.
    if (!isWaiting()) saveIn(saveAfterMs);
    notify();
  });

  return {
    kind: "saved",
    editor,
    isReadOnly,
    get status() {
      if (savedDoc === editor.doc) return "saved";
      return isWaiting() ? "waiting" : error ? "stopped" : "unsaved";
    },
    get error() {
      return error;
    },
    get conflict() {
      return conflict;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    save,
    replaceTheirs() {
      // In turn, so an edit made meanwhile isn't saved to the draft halfway.
      return inTurn(async () => {
        const current = await store.load(documentId);
        target = { documentId, version: current?.version ?? null };
        conflict = null;
        savedDoc = null;
        unanswered = null;
        await saveOnce();
      });
    },
    async close() {
      if (!isClosed) await save();
      isClosed = true;
      clearTimeout(timer);
      stopListening();
      listeners.clear();
    },
  };
}
