// Save and load, no realtime: an editor on a DocumentStore. The rules it follows are in docs/backend/document-store.md.
import { BackendError, defaultTimeoutMs, isBackendError, recoveryFor, type Backend } from "@molat/backend";
import { createEditor, type Doc, type Editor } from "@molat/engine";
import { dropUnsavedText, keepUnsavedText, readUnsavedText, type UnsavedText, type UnsavedTextPlace } from "@molat/offline";
import { answerWithin, backendErrorOf, DocumentError } from "./document-error.ts";
import { localDatabaseName } from "./local-database.ts";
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
 * - `waiting`: a save failed for a reason that can pass (`error`); it is tried again by itself.
 * - `stopped`: a save was refused (`error`). The next edit, or `save()`, tries again.
 */
export type SaveStatus = "saved" | "unsaved" | "waiting" | "stopped";

export interface SavedDocument {
  readonly kind: "saved";
  readonly editor: Editor;
  /** This user may not save. It can change while the document is open, when a save is refused or taken again. */
  readonly isReadOnly: boolean;
  readonly status: SaveStatus;
  readonly error: DocumentError | null;
  /**
   * Someone else saved this document first, so nothing here overwrites it. This version is kept as the document
   * `draftId`, and further edits go there; with no `draftId` it is only in this browser. Let the user choose:
   * `replaceTheirs()`, or see theirs by closing the document and opening it again (with no `draftId`, `discard()` first).
   */
  readonly conflict: { readonly draftId: string | null } | null;
  onChange(listener: () => void): () => void;
  /** Saves everything typed before the call. If a save fails, `status` is not `saved`: look at it before leaving. */
  save(): Promise<void>;
  /** The user's explicit choice after a conflict: this version replaces the one saved meanwhile. Rejects with a `DocumentError` when it can't be reached. */
  replaceTheirs(): Promise<void>;
  /** The user's explicit choice to lose what isn't saved. Nothing is saved after it, so close the document next. */
  discard(): Promise<void>;
  /**
   * Saves what isn't saved yet, then stops. When that fails, or takes longer than 10 s, it keeps the edits in this
   * browser if it can, where opening the document finds and saves them, and rejects with a `DocumentError`.
   */
  close(): Promise<void>;
}

/** What is kept in the browser: the text, the version it is based on, and an older text the backend may have by now. */
interface KeptDocument {
  readonly doc: Doc;
  readonly version: string | null;
  readonly unanswered: Doc | null;
}

/** How long after a save was refused for lack of access it is tried again. */
const retryAccessMs = 30_000;

/** The saves going on, per user and document: opening a document again waits for them, so it loads what they store. */
const running = new Map<string, Set<Promise<void>>>();

function track(key: string, work: Promise<void>): Promise<void> {
  const works = running.get(key) ?? new Set();
  running.set(key, works.add(work));
  const done = (): void => {
    works.delete(work);
    if (works.size === 0 && running.get(key) === works) running.delete(key);
  };
  work.then(done, done);
  return work;
}

const isSameDoc = (left: Doc, right: Doc): boolean => JSON.stringify(left) === JSON.stringify(right);

const answer = <T>(call: Promise<T>): Promise<T> => answerWithin(defaultTimeoutMs, call);

export async function openSaved(backend: Backend, documentId: string, options: SavedOptions = {}): Promise<SavedDocument> {
  const store = backend.documents;
  if (!store) throw new TypeError("openSaved needs backend.documents");
  const saveAfterMs = options.saveAfterMs ?? 1000;
  const { actor } = backend.identity;
  const databaseName = localDatabaseName(actor);
  const place: UnsavedTextPlace = { documentId, databaseName };
  const runningKey = JSON.stringify([databaseName, documentId]);
  await Promise.allSettled(running.get(runningKey) ?? []);
  const loaded = await answer(store.load(documentId));
  const isLoadedReadOnly = loaded?.isReadOnly === true;
  let isReadOnly = isLoadedReadOnly;

  // Text a visit before this one couldn't save. A reader can't save it either, so it stays where it is.
  let kept: { readonly place: UnsavedTextPlace; readonly key: UnsavedText["key"] } | null = null;
  const restored = isLoadedReadOnly ? null : await restore();
  const editor = restored?.editor ?? createEditor({ doc: loaded?.doc ?? options.starter ?? emptyDocument, actor });
  // Shows cells an outside merge hid. It is stored with the first edit.
  if (!isReadOnly) editor.repairTables();

  // Where saves go: this document, or after a conflict its draft.
  let target: { documentId: string; version: string | null } = { documentId, version: restored ? restored.version : (loaded?.version ?? null) };
  let savedDoc: Doc | null = restored ? null : editor.doc;
  // Sent without an answer, so the backend may have it all the same: sent again until there is one, before newer edits.
  let unanswered: Doc | null = restored?.unanswered ?? null;
  let beingSent: Doc | null = null;
  let error: BackendError | null = null;
  let conflict: { draftId: string | null } | null = null;
  let isClosed = false;
  let isDiscarded = false;
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };

  async function restore(): Promise<{ editor: Editor; version: string | null; unanswered: Doc | null } | null> {
    try {
      const stored = await answer(readUnsavedText(place));
      if (!stored) return null;
      const { doc, version, unanswered } = JSON.parse(stored.text) as KeptDocument;
      if (loaded && isSameDoc(loaded.doc, doc)) {
        // Its save arrived after all.
        await answer(dropUnsavedText(place, stored.key));
        return null;
      }
      const editor = createEditor({ doc, actor });
      kept = { place, key: stored.key };
      return { editor, version, unanswered };
    } catch (cause) {
      // No storage here, or a text this version can't read: it stays, and the document opens without it.
      if (typeof indexedDB === "object") console.warn("no unsaved text could be read from this browser", cause);
      return null;
    }
  }

  function saveIn(ms: number): void {
    clearTimeout(timer);
    if (!isClosed) timer = setTimeout(() => void save(), ms);
  }

  /** Nothing is saved after a conflict without a draft, until the user chooses. */
  const isHeld = (): boolean => isDiscarded || isLoadedReadOnly || conflict?.draftId === null;

  function isUnreached(): boolean {
    const recovery = error && recoveryFor(error.kind);
    return recovery === "reconnect" || recovery === "back-off";
  }
  const isWaiting = (): boolean => isUnreached() || error?.kind === "forbidden";

  /** One at a time: whatever changes where or what is saved waits for the save before it. */
  async function inTurn(task: () => Promise<void>): Promise<void> {
    while (saving) await saving.catch(() => {});
    saving = track(
      runningKey,
      task().finally(() => {
        saving = undefined;
        notify();
      }),
    );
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
    beingSent = doc;
    try {
      try {
        const { version } = await answer(store!.save(target.documentId, doc, target.version));
        noteSaved(doc, version);
      } catch (cause) {
        if (!isBackendError(cause) || cause.kind !== "conflict") throw cause;
        await settleConflict(doc);
      }
      error = null;
      isReadOnly = false;
      retries = 0;
      if (savedDoc === editor.doc) await dropKept();
      else saveIn(saveAfterMs);
    } catch (cause) {
      error = isBackendError(cause) ? cause : new BackendError("invalid", "the save failed", { cause });
      unanswered = isUnreached() ? doc : null;
      if (error.kind === "forbidden") {
        isReadOnly = true;
        saveIn(retryAccessMs);
      } else if (isWaiting()) saveIn(Math.max(error.retryAfterMs ?? 0, Math.min(30_000, 1000 * 2 ** retries++)));
    } finally {
      beingSent = null;
    }
  }

  function noteSaved(doc: Doc, version: string): void {
    target = { ...target, version };
    savedDoc = doc;
    unanswered = null;
  }

  async function settleConflict(doc: Doc): Promise<void> {
    const current = await answer(store!.load(target.documentId));
    // Our own earlier save, whose answer never came: go on from it.
    if (current && isSameDoc(current.doc, doc)) {
      noteSaved(doc, current.version);
      return;
    }
    if (!store!.create) {
      conflict = { draftId: null };
      return;
    }
    const draft = await answer(store!.create(doc));
    target = { documentId: draft.documentId, version: null };
    conflict = { draftId: draft.documentId };
    noteSaved(doc, draft.version);
  }

  /** The backend has it, or the user gave it up. */
  async function dropKept(): Promise<void> {
    if (!kept) return;
    const { place, key } = kept;
    kept = null;
    await answer(dropUnsavedText(place, key)).catch((cause: unknown) => console.warn("saved text is still kept in this browser", cause));
  }

  async function keepInBrowser(): Promise<boolean> {
    const text = JSON.stringify({ doc: editor.doc, version: target.version, unanswered: unanswered ?? beingSent } satisfies KeptDocument);
    const place: UnsavedTextPlace = { documentId: target.documentId, databaseName };
    // A draft has a place of its own, so the text it came from isn't replaced by it.
    const replaces = kept?.place.documentId === place.documentId ? kept.key : null;
    try {
      kept = { place, key: await answer(keepUnsavedText(place, text, replaces)) };
      return true;
    } catch {
      return false;
    }
  }

  async function close(): Promise<void> {
    await answer(save()).catch(() => {});
    isClosed = true;
    clearTimeout(timer);
    stopListening();
    listeners.clear();
    if (isDiscarded || isLoadedReadOnly || savedDoc === editor.doc) return;
    const reason = errorNow() ?? (conflict ? new DocumentError("conflict", "someone else saved this document first") : new DocumentError("offline", "the last save got no answer in time"));
    throw new DocumentError(reason.code, reason.message, { cause: reason.cause, isKeptInBrowser: await keepInBrowser() });
  }

  const errorNow = (): DocumentError | null => error && backendErrorOf(error);

  const stopListening = editor.subscribe((change) => {
    if (!change.docChanged || isHeld()) return;
    // While a failed save waits, it takes this edit along.
    if (!isWaiting()) saveIn(saveAfterMs);
    notify();
  });
  if (restored) saveIn(0);

  return {
    kind: "saved",
    editor,
    get isReadOnly() {
      return isReadOnly;
    },
    get status() {
      if (savedDoc === editor.doc) return "saved";
      return isWaiting() ? "waiting" : error ? "stopped" : "unsaved";
    },
    get error() {
      return errorNow();
    },
    get conflict() {
      return conflict;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    save,
    async replaceTheirs() {
      // In turn, so an edit made meanwhile isn't saved to the draft halfway.
      await inTurn(async () => {
        const current = await answer(store.load(documentId));
        target = { documentId, version: current?.version ?? null };
        conflict = null;
        savedDoc = null;
        unanswered = null;
        await saveOnce();
      }).catch((cause: unknown) => {
        throw backendErrorOf(cause);
      });
    },
    async discard() {
      isDiscarded = true;
      clearTimeout(timer);
      await inTurn(async () => {
        clearTimeout(timer);
        savedDoc = editor.doc;
        unanswered = null;
        error = null;
        conflict = null;
        await dropKept();
      });
    },
    close: () => (closing ??= track(runningKey, close())),
  };
}
