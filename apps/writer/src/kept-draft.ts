// The document, kept in this browser by @molat/offline: a reload shows it again, and other tabs with Writer open follow along.
import type { Doc, Editor } from "@molat/engine";
import { OfflineProvider, type SyncErrorCode } from "@molat/offline";
import { bindEditor, bindYDoc, readDoc } from "@molat/sync";
import * as Y from "yjs";
import { checkKinds, type CheckKind } from "./check-result.ts";

/** What a suggestion carries beside the document. */
export interface SuggestionNote {
  readonly reason: string;
  readonly alternatives: readonly string[];
  readonly skill?: string;
  readonly kind?: CheckKind;
}

export interface KeptDraft {
  /** The document as it was when the page opened: the kept one, or the initial one on a first visit. */
  readonly doc: Doc;
  /** The kept suggestion notes, by suggestion id. */
  readonly notes: ReadonlyMap<string, SuggestionNote>;
  /** Keeps every later change `editor` makes. Its doc must still be `doc`. */
  follow(editor: Editor): void;
  keepNote(suggestion: string, note: SuggestionNote): void;
  /** Calls `listener` now, and whenever what the page should say about keeping the draft may have changed. */
  onStateChange(listener: (state: string) => void): void;
  /** Calls `listener` with each note another tab adds. */
  onNoteFromOtherTab(listener: (suggestion: string, note: SuggestionNote) => void): void;
}

/** Opens the draft kept in this browser, or `initial` when there is none. When the browser can't keep it, the draft lives in the page only and the state says so. */
export async function openKeptDraft(documentId: string, initial: Doc): Promise<KeptDraft> {
  const ydoc = new Y.Doc();
  const provider = new OfflineProvider({ documentId, doc: ydoc });
  await provider.whenLoaded;
  if (readDoc(ydoc).blocks.length === 0) {
    const writer = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
    writer.applyOperations(initial.blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })));
    writer.destroy();
  }
  const stored = ydoc.getMap<unknown>("writer-suggestion-notes");
  const notes = new Map<string, SuggestionNote>();
  for (const [suggestion, value] of stored) {
    const note = readNote(value);
    if (note) notes.set(suggestion, note);
  }
  return {
    doc: readDoc(ydoc),
    notes,
    follow: (editor) => void bindEditor(ydoc, editor, { canWrite: true }),
    keepNote: (suggestion, note) => void stored.set(suggestion, note),
    onStateChange(listener) {
      const tell = () => listener(keptState(provider.error?.code));
      provider.onChange(tell);
      tell();
    },
    onNoteFromOtherTab(listener) {
      stored.observe((event) => {
        if (event.transaction.local) return;
        for (const suggestion of event.keysChanged) {
          const note = readNote(stored.get(suggestion));
          if (note) listener(suggestion, note);
        }
      });
    },
  };
}

/** What the page says about where the draft is. */
export function keptState(error: SyncErrorCode | undefined): string {
  if (error === undefined) return "Your document is kept in this browser, on this device only.";
  if (error === "storage-full") return "This browser's storage is full: your latest changes are lost when you reload or close the page.";
  return "Not kept: this browser can't store it. The text is lost when you reload or close the page.";
}

/** A stored note, or null when it isn't one (an older or newer version of the page may have written it). */
export function readNote(value: unknown): SuggestionNote | null {
  if (typeof value !== "object" || value === null) return null;
  const { reason, alternatives, skill, kind } = value as Record<string, unknown>;
  if (typeof reason !== "string" || !Array.isArray(alternatives) || !alternatives.every((wording) => typeof wording === "string")) return null;
  const known = checkKinds.find((candidate) => candidate === kind);
  return { reason, alternatives, ...(typeof skill === "string" ? { skill } : {}), ...(known ? { kind: known } : {}) };
}
