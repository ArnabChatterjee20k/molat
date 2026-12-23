// The first screen: the page's own headline and text in the editor, with the agent's suggestions beside them.
import { findSuggestions, type Editor, type Suggestion } from "@molat/engine";
import { agentActor, openingDocument, visitorActor } from "./opening-document.ts";
import { enableControls, keepCaretOnPress, NamedCaret, oncePerFrame, PageEditor, partOf, reducedMotion, setAvailable, whileWatched } from "./page-editor.ts";
import { recordInLedger } from "./page-ledger.ts";
import { ReviewingAgent } from "./reviewing-agent.ts";
import { settleInsertions, stopSettling } from "./settle-insertions.ts";
import { TwoCopies } from "./two-copies.ts";

declare global {
  interface Window {
    /** The first screen's two editors, for e2e tests and poking in the console. */
    molatLandingDemo: { readonly visitor: Editor; readonly agent: Editor };
  }
}

/** Time between two characters of the agent's typing. */
const TICK_MS = 45;
/** The highlight on the text of the suggestion a note is about. */
const POINTED_AT = "molat-pointed-at";
/** From this width on, notes sit beside the text they are about. */
const besideText = window.matchMedia("(min-width: 1000px)");
const NOTE_GAP = 20;

export function mountOpening(piece: HTMLElement): void {
  const place = partOf(piece, "[data-opening-document]");
  const noteList = partOf(piece, "[data-notes]");
  const status = partOf(piece, "[data-opening-status]");
  const checkButton = partOf(piece, "[data-check]");
  const undoButton = partOf(piece, "[data-undo]");
  const resetButton = partOf(piece, "[data-reset]");

  let copies!: TwoCopies;
  let agent!: ReviewingAgent;
  /** The notes on the page, by suggestion. */
  const notes = new Map<string, HTMLElement>();
  /** Whether the next note comes from the agent's own typing: only then does it fade in. */
  let isAgentTurn = false;
  /** How many notes there were when the status line was written: it no longer holds once that changes. */
  let notesWhenSaid = 0;
  const say = (text: string): void => {
    status.textContent = text;
    notesWhenSaid = notes.size;
  };

  const start = (): void => {
    copies = new TwoCopies(openingDocument, visitorActor, agentActor);
    agent = new ReviewingAgent(copies.second.editor);
    copies.onChange(scheduleDraw);
    recordInLedger(copies.first.editor);
    copies.first.editor.subscribe(({ docChanged, actor }) => {
      if (!docChanged || actor.id !== visitorActor.id) return;
      stopSettling(place);
      say("");
    });
    window.molatLandingDemo = { visitor: copies.first.editor, agent: copies.second.editor };
  };

  /** Marks the text a note is about, or with null nothing. */
  const pointAt = (suggestion: Suggestion | null): void => {
    if (!("highlights" in CSS)) return;
    const ranges: Range[] = [];
    for (const { blockId, from, to } of suggestion ? [...suggestion.deletions, ...suggestion.insertions] : []) {
      const start = shown.view?.domFromPoint({ blockId, offset: from });
      const end = shown.view?.domFromPoint({ blockId, offset: to });
      if (!start || !end) continue;
      const range = document.createRange();
      range.setStart(start.node, start.offset);
      range.setEnd(end.node, end.offset);
      ranges.push(range);
    }
    CSS.highlights.set(POINTED_AT, new Highlight(...ranges));
  };
  const suggestionById = (id: string): Suggestion | null => findSuggestions(copies.first.editor.doc).find((suggestion) => suggestion.id === id) ?? null;

  const resolve = (id: string, command: "acceptSuggestion" | "rejectSuggestion", isKeyboard: boolean): void => {
    const ids = [...notes.keys()];
    const settle = command === "acceptSuggestion" && !isKeyboard && !reducedMotion.matches ? settleInsertions(place, id) : null;
    if (!copies.first.editor.command(command, { suggestion: id }).ok) return;
    settle?.();
    pointAt(null);
    draw();
    const left = notes.size;
    say(`${command === "acceptSuggestion" ? "Accepted" : "Rejected"}. ${left === 0 ? "Nothing left to review." : `${left} to go.`} Undo brings it back.`);
    // The button that had the focus is gone: the next note takes it, or the one before.
    if (isKeyboard) (notes.get(ids[ids.indexOf(id) + 1] ?? "") ?? [...notes.values()].at(-1))?.querySelector("button")?.focus({ preventScroll: true });
    if (isKeyboard && left === 0) checkButton.focus({ preventScroll: true });
  };

  const makeNote = (id: string): HTMLElement => {
    const note = document.createElement("li");
    note.className = "note";
    if (isAgentTurn && !reducedMotion.matches) note.dataset.arriving = "";
    const author = document.createElement("b");
    author.textContent = "agent suggests";
    const reason = document.createElement("span");
    reason.className = "note-reason";
    const buttons = document.createElement("span");
    buttons.className = "note-buttons";
    for (const [label, command] of [["Accept", "acceptSuggestion"], ["Reject", "rejectSuggestion"]] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = label === "Accept" ? "button button-small button-accept" : "button button-small button-ghost";
      button.textContent = label;
      // A click made with the keyboard has no press count.
      button.addEventListener("click", (event) => resolve(id, command, event.detail === 0));
      keepCaretOnPress(button);
      buttons.append(button);
    }
    note.append(author, reason, buttons);
    note.addEventListener("pointerenter", () => pointAt(suggestionById(id)));
    note.addEventListener("pointerleave", () => pointAt(null));
    note.addEventListener("focusin", () => pointAt(suggestionById(id)));
    note.addEventListener("focusout", () => pointAt(null));
    return note;
  };

  const describe = ({ id, deletions, insertions }: Suggestion): string => {
    const kind = insertions.length === 0 ? "Take this out." : deletions.length === 0 ? "Add this." : "Swap this.";
    return `${kind} ${agent.reasonFor(id) ?? ""}`;
  };

  const drawNotes = (): void => {
    const suggestions = findSuggestions(copies.first.editor.doc);
    const listed = new Set(suggestions.map(({ id }) => id));
    for (const [id, note] of notes) {
      if (listed.has(id)) continue;
      note.remove();
      notes.delete(id);
    }
    suggestions.forEach((suggestion, index) => {
      const note = notes.get(suggestion.id) ?? makeNote(suggestion.id);
      notes.set(suggestion.id, note);
      const reason = partOf(note, ".note-reason");
      const text = describe(suggestion);
      if (reason.textContent !== text) reason.textContent = text;
      if (noteList.children[index] !== note) noteList.insertBefore(note, noteList.children[index] ?? null);
    });
    placeNotes(suggestions);
  };

  /** Puts each note level with its text, or below the note before it. */
  const placeNotes = (suggestions: readonly Suggestion[]): void => {
    const top = noteList.getBoundingClientRect().y;
    let bottom = 0;
    for (const suggestion of suggestions) {
      const note = notes.get(suggestion.id)!;
      const range = suggestion.deletions[0] ?? suggestion.insertions[0]!;
      const rect = besideText.matches ? shown.view?.rectOf({ kind: "text", anchor: { blockId: range.blockId, offset: range.from }, head: { blockId: range.blockId, offset: range.to } }) : null;
      const at = Math.max(bottom, rect ? rect.y - top : 0);
      note.style.marginTop = besideText.matches ? `${Math.round(at - bottom + (bottom === 0 ? 0 : NOTE_GAP))}px` : "";
      bottom = at + (bottom === 0 ? 0 : NOTE_GAP) + note.offsetHeight;
    }
  };

  const draw = (): void => {
    drawNotes();
    agentCaret.show(shown.view, copies.first.peerCaret);
    const { status: work } = agent;
    partOf(piece, "[data-agent-status]").textContent = work === "typing" ? "agent is typing" : work === "reading" ? "agent is reading along" : "agent is done for now";
    piece.dataset.agent = work;
    if (notes.size !== notesWhenSaid) say("");
    setAvailable(undoButton, copies.first.editor.can("undo"));
  };
  const scheduleDraw = oncePerFrame(draw);

  checkButton.addEventListener("click", () => {
    stopSettling(place);
    const found = agent.check();
    draw();
    say(found === 0 ? "Nothing to fix. Type “teh” or “in order to” somewhere and ask again." : `${found} ${found === 1 ? "suggestion" : "suggestions"} from the agent.`);
  });
  undoButton.addEventListener("click", () => {
    if (!copies.first.editor.command("undo").ok) say("Nothing of yours to undo.");
  });
  resetButton.addEventListener("click", () => {
    copies.destroy();
    for (const note of notes.values()) note.remove();
    notes.clear();
    start();
    shown.show(copies.first.editor);
    say("");
    draw();
  });
  keepCaretOnPress(checkButton, undoButton, resetButton);

  start();
  const shown = new PageEditor(place, copies.first.editor, { label: "This page’s opening text" });
  const agentCaret = new NamedCaret(place, "agent", "agent");
  noteList.replaceChildren();
  draw();
  new MutationObserver(scheduleDraw).observe(shown.element, { childList: true, characterData: true, subtree: true });
  new ResizeObserver(scheduleDraw).observe(place);
  void document.fonts.ready.then(scheduleDraw);
  enableControls(piece);
  whileWatched(piece, TICK_MS, () => {
    if (agent.status === "done") return;
    isAgentTurn = true;
    const before = agent.status;
    if (reducedMotion.matches) agent.finishNow();
    else agent.tick();
    copies.second.share(agent.status === "typing" ? copies.second.editor.selection : null);
    draw();
    isAgentTurn = false;
    if (before !== agent.status) scheduleDraw();
  });
}
