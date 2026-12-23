// Edits a DocumentStore doesn't have yet, kept in this browser while someone types, when the page is hidden, and on close.
import { defaultTimeoutMs } from "@molat/backend";
import type { Doc } from "@molat/engine";
import { UnsavedTextStore } from "@molat/offline";
import { answerWithin } from "./document-error.ts";

/** What isn't saved, where its next save goes, and an older text the backend may have by now. */
export interface UnsavedEdits {
  readonly doc: Doc;
  readonly target: { readonly documentId: string; readonly version: string | null };
  readonly unanswered: Doc | null;
}

export interface KeptText {
  /** The edits a page that is gone left here, as `use` makes them ready, or null. Those `use` calls "saved" are dropped. */
  takeOver<T extends object>(use: (left: UnsavedEdits) => T | "saved"): Promise<T | null>;
  /** Keeps the edits within `ms`. Calls before then change nothing, so typing on doesn't put it off. */
  keepSoon(ms?: number): void;
  drop(): Promise<void>;
  /** Keeps the edits, if there are any, for the next visit. Resolves with whether they are safe here. */
  close(): Promise<boolean>;
}

/** What is stored. A version of this code without `draftVersion` finds no version, so it never saves over a document. */
interface StoredEdits {
  readonly doc: Doc;
  readonly version: string | null;
  readonly unanswered: Doc | null;
  /** The version of the draft the edits belong to. */
  readonly draftVersion?: string | null;
}

/** At most one write a second while someone types, and fewer when a big document makes writing slow. */
const keepAfterMs = 1000;
const restPerWork = 20;

const answer = <T>(call: Promise<T>): Promise<T> => answerWithin(defaultTimeoutMs, call);

/** `current` gives the edits to keep, or null when there are none. Resolves null when this browser can't keep any. */
export async function openKeptText(documentId: string, databaseName: string, current: () => UnsavedEdits | null): Promise<KeptText | null> {
  // Until the first edit the document may still be opening, so `current` isn't asked.
  let isEdited = false;
  const now = (): UnsavedEdits | null => (isEdited ? current() : null);
  /** The document as it was when the database was deleted. It isn't written back, but what is typed after that is. */
  let lostDoc: Doc | null = null;
  let store: UnsavedTextStore;
  try {
    store = await answer(UnsavedTextStore.open(documentId, { databaseName, hasUnsavedEdits: () => now() !== null, onDatabaseLost: () => void (lostDoc = now()?.doc ?? null) }));
  } catch (cause) {
    if (typeof indexedDB === "object") console.warn("unsaved text can't be kept in this browser", cause);
    return null;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let dueAt = Infinity;
  let workMs = 0;
  let isClosed = false;
  let hasWarned = false;
  let lastKept: UnsavedEdits | null = null;

  function stopTimer(): void {
    clearTimeout(timer);
    dueAt = Infinity;
  }

  async function keep(edits: UnsavedEdits, isPageLeaving = false): Promise<boolean> {
    stopTimer();
    const { doc, target, unanswered } = edits;
    if (doc === lostDoc) return false;
    const isDraft = target.documentId !== documentId;
    const startedAt = performance.now();
    const text = JSON.stringify({ doc, version: isDraft ? null : target.version, unanswered, ...(isDraft ? { draftVersion: target.version } : {}) } satisfies StoredEdits);
    workMs = performance.now() - startedAt;
    try {
      const isKept = await store.keep({ text, draftId: isDraft ? target.documentId : null }, isPageLeaving);
      if (isKept) lastKept = edits;
      return isKept;
    } catch (cause) {
      if (!hasWarned) console.warn("unsaved text couldn't be kept in this browser", cause);
      hasWarned = true;
      return false;
    }
  }

  function keepIfChanged(): void {
    stopTimer();
    const edits = now();
    if (!edits || isClosed) return;
    const isKept = lastKept?.doc === edits.doc && lastKept.target === edits.target && lastKept.unanswered === edits.unanswered;
    if (!isKept) void keep(edits);
  }

  const onHidden = (event: Event): void => {
    if (event.type !== "pagehide" && document.visibilityState !== "hidden") return;
    const edits = now();
    if (edits) void keep(edits, true);
  };
  const page = store.canKeepWhileOpen && typeof window === "object" ? window : null;
  page?.addEventListener("pagehide", onHidden);
  page?.addEventListener("visibilitychange", onHidden);

  return {
    async takeOver(use) {
      try {
        for (;;) {
          const taken = await answer(
            store.takeOver(({ text, draftId }) => {
              try {
                const { doc, version, unanswered, draftVersion } = JSON.parse(text) as StoredEdits;
                return use({ doc, target: draftId === null ? { documentId, version } : { documentId: draftId, version: draftVersion ?? null }, unanswered });
              } catch (cause) {
                console.warn("unsaved text in this browser can't be read", cause);
                return null;
              }
            }),
          );
          if (taken !== "saved") return taken;
          await answer(store.drop());
        }
      } catch (cause) {
        console.warn("no unsaved text could be read from this browser", cause);
        return null;
      }
    },
    keepSoon(ms = Math.max(keepAfterMs, workMs * restPerWork)) {
      isEdited = true;
      if (!store.canKeepWhileOpen || isClosed) return;
      if (ms === 0) return keepIfChanged();
      if (dueAt <= Date.now() + ms) return;
      stopTimer();
      dueAt = Date.now() + ms;
      timer = setTimeout(keepIfChanged, ms);
    },
    async drop() {
      stopTimer();
      lastKept = null;
      if (isClosed) return;
      await answer(store.drop()).catch((cause: unknown) => console.warn("saved text is still kept in this browser", cause));
    },
    async close() {
      isClosed = true;
      stopTimer();
      page?.removeEventListener("pagehide", onHidden);
      page?.removeEventListener("visibilitychange", onHidden);
      const edits = now();
      const isKept = edits !== null && (await answer(keep(edits)).catch(() => false));
      await answer(store.close()).catch(() => {});
      return isKept;
    },
  };
}
