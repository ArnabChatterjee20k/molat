// Pastes that wait for what reads them to load. Each keeps what was on the clipboard, which is gone when the event ends,
// and its place, which moves with the edits made meanwhile.
import { checkSelection, copiedBlocks, findBlock, mapPoint, type Doc, type EditorChange, type Operation, type Schema, type Selection } from "@molat/engine";
import { isCaret, sameSelection } from "./selection.ts";

/** What a paste or drop carries. */
export interface PastedContent {
  readonly html: string;
  readonly text: string;
  /** Blocks copied from an editor, as written by `writeBlocks`. */
  readonly copied: string;
}

export interface WaitingPaste {
  readonly content: PastedContent;
  /** Where it goes. Null when that place is gone. */
  place: Selection | null;
  /** What was selected, which it replaces if that is still the same. */
  readonly replaced: string;
  state: "loading" | "loaded" | "failed";
  /** Whether the person changed nothing since: undo then takes it back before it is in. */
  isLastEdit: boolean;
}

export class WaitingPastes {
  #waiting: WaitingPaste[] = [];
  /** The one undo took back last, for redo, until the person changes something. */
  #takenBack: WaitingPaste | null = null;

  add(content: PastedContent, doc: Doc, schema: Schema | undefined, place: Selection): WaitingPaste {
    const paste: WaitingPaste = { content, place, replaced: selectedIn(doc, schema, place), state: "loading", isLastEdit: true };
    this.#waiting.push(paste);
    this.#takenBack = null;
    return paste;
  }

  follow(change: EditorChange, isOwn: boolean): void {
    if (!change.docChanged) return;
    if (isOwn) this.#takenBack = null;
    for (const paste of this.#takenBack ? [...this.#waiting, this.#takenBack] : this.#waiting) {
      if (isOwn) paste.isLastEdit = false;
      for (const op of change.transaction.ops) paste.place &&= placeAfter(paste.place, op);
    }
  }

  /** The next paste whose turn it is, and where it goes in; null when that can't be told. They go in in the order they were made. */
  take(doc: Doc, schema: Schema | undefined, selection: Selection): { readonly paste: WaitingPaste; readonly place: Selection | null } | null {
    if (!this.#waiting[0] || this.#waiting[0].state === "loading") return null;
    const paste = this.#waiting.shift()!;
    const { place } = paste;
    // With its place gone it goes in where the caret is now, so that it isn't lost.
    if (!place || !checkSelection(doc, place).ok) return { paste, place: caretOf(selection) };
    // What is selected isn't what was: it stays, and the paste goes in beside it.
    return { paste, place: isCaret(place) || selectedIn(doc, schema, place) === paste.replaced ? place : caretOf(place) };
  }

  /** Pastes made at the same place as the one that just went in come after it. */
  goAfter(place: Selection, end: Selection): void {
    for (const paste of this.#waiting) if (paste.place && sameSelection(paste.place, place)) paste.place = end;
  }

  /** Forgets the last paste, if the person changed nothing since. */
  takeBack(): boolean {
    if (!this.#waiting.at(-1)?.isLastEdit) return false;
    this.#takenBack = this.#waiting.pop()!;
    return true;
  }

  /** Has the paste that was forgotten wait again, if the person changed nothing since. */
  putBack(): boolean {
    if (!this.#takenBack) return false;
    this.#waiting.push(this.#takenBack);
    this.#takenBack = null;
    return true;
  }

  clear(): void {
    this.#waiting = [];
    this.#takenBack = null;
  }
}

/** A caret at one end of the selected text; null for selected blocks. */
const caretOf = (selection: Selection): Selection | null => (selection.kind === "text" ? { kind: "text", anchor: selection.anchor, head: selection.anchor } : null);

/** What is typed at the place comes after the paste, so the place stays before it. */
function placeAfter(place: Selection, op: Operation): Selection | null {
  if (place.kind === "blocks") return place;
  const anchor = mapPoint(place.anchor, { op }, -1);
  const head = mapPoint(place.head, { op }, -1);
  return anchor && head && { kind: "text", anchor, head };
}

/** What is selected, to tell whether it has changed: the whole document when the selection can't be told on its own. */
function selectedIn(doc: Doc, schema: Schema | undefined, selection: Selection): string {
  if (isCaret(selection)) return "";
  const selected = selection.kind === "blocks" ? selection.blockIds.map((id) => findBlock(doc, id)) : schema && copiedBlocks(doc, selection, schema);
  return JSON.stringify(selected ?? doc.blocks);
}
