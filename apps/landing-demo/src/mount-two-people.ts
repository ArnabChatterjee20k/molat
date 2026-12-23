// Two people in one document: two editors, two copies, and the line between them, which the visitor can cut.
import type { Editor } from "@molat/engine";
import { ben, dinnerPlan, you } from "./dinner-plan.ts";
import { enableControls, keepCaretOnPress, NamedCaret, oncePerFrame, PageEditor, partOf, reducedMotion, setAvailable, whileWatched } from "./page-editor.ts";
import { pageLedger, recordInLedger } from "./page-ledger.ts";
import { TwoCopies } from "./two-copies.ts";
import { TypingBen } from "./typing-ben.ts";

const TICK_MS = 45;

const edits = (count: number): string => `${count} ${count === 1 ? "edit" : "edits"}`;

export function mountTwoPeople(piece: HTMLElement): void {
  const copies = new TwoCopies(dinnerPlan, you, ben);
  const typingBen = new TypingBen(copies.second.editor);
  recordInLedger(copies.first.editor);

  const lineButton = partOf(piece, "[data-line-toggle]");
  const benButton = partOf(piece, "[data-let-ben]");
  const line = partOf(piece, "[data-line]");
  const desks = ([["you", copies.first, "ben"], ["ben", copies.second, "you"]] as const).map(([name, copy, other]) => {
    const desk = partOf(piece, `[data-desk=${name}]`);
    const place = partOf(desk, "[data-desk-document]");
    const shown = new PageEditor(place, copy.editor, { label: `${name === "you" ? "Your" : "Ben’s"} copy of the dinner plan` });
    const caret = new NamedCaret(place, other, "user");
    const undoButton = partOf(desk, "[data-undo]");
    undoButton.addEventListener("click", () => void copy.editor.command("undo"));
    keepCaretOnPress(undoButton);
    // The other person sees this caret while the editor has the focus.
    const share = () => copy.share(shown.element.contains(document.activeElement) ? copy.editor.selection : null);
    shown.element.addEventListener("focusin", share);
    shown.element.addEventListener("focusout", () => queueMicrotask(share));
    copy.editor.subscribe(({ selectionChanged, docChanged }) => {
      if ((selectionChanged || docChanged) && shown.element.contains(document.activeElement)) share();
    });
    new MutationObserver(() => scheduleDraw()).observe(shown.element, { childList: true, characterData: true, subtree: true });
    return { desk, copy, shown, caret, undoButton };
  });

  const draw = (): void => {
    const { isOnline } = copies;
    piece.dataset.line = isOnline ? "joined" : "cut";
    lineButton.textContent = isOnline ? "Cut the line" : "Join them again";
    line.dataset.state = isOnline ? "joined" : "cut";
    for (const { desk, copy, shown, caret, undoButton } of desks) {
      const waiting = copies.waitingIn(copy);
      partOf(desk, "[data-desk-status]").textContent = isOnline ? "in step" : waiting === 0 ? "on its own" : `${edits(waiting)} waiting`;
      caret.show(shown.view, copy.peerCaret);
      setAvailable(undoButton, (copy.editor as Editor).can("undo"));
    }
    setAvailable(benButton, typingBen.hasMore && !typingBen.isTyping);
  };
  const scheduleDraw = oncePerFrame(draw);
  copies.onChange(scheduleDraw);

  lineButton.addEventListener("click", () => {
    if (copies.isOnline) {
      copies.goOffline();
      pageLedger.note("line cut · each copy keeps its own edits");
    } else {
      pageLedger.note(`joined · you send ${edits(copies.waitingIn(copies.first))}, ben sends ${edits(copies.waitingIn(copies.second))}`);
      copies.goOnline();
    }
    draw();
  });
  benButton.addEventListener("click", () => {
    typingBen.start();
    if (reducedMotion.matches) copies.second.share(typingBen.type(Infinity));
    draw();
  });
  keepCaretOnPress(lineButton, benButton);

  draw();
  enableControls(piece);
  whileWatched(piece, TICK_MS, () => {
    if (typingBen.isTyping) copies.second.share(typingBen.type(1));
  });
}
