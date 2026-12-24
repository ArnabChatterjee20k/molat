// Undo right after the agent's suggestion takes that suggestion away, and redo brings it back. The edits stay the
// agent's, so they aren't in the person's own history. No DOM.
import { invertOperations, ok } from "@molat/engine";
import type { Actor, Doc, Editor, Operation, Result } from "@molat/engine";

/** What one run of the agent did, and the document on either side of it. */
interface SuggestedStep {
  readonly ops: readonly Operation[];
  readonly actor: Actor;
  readonly before: Doc;
  readonly after: Doc;
}

export interface SuggestionUndo {
  /** The editor to give to the page: its undo and redo know the last suggestion. */
  readonly editor: Editor;
  /**
   * Follows a run by `actor` from now on. Call the result when its suggestion is finished. When anyone else edited
   * meanwhile, undo stays with the person's own edits.
   */
  watch(actor: Actor): () => void;
}

/** Whether two documents say the same. Undo makes blocks anew, so a block can be equal without being the same object. */
function isSameDoc(a: Doc, b: Doc): boolean {
  return a === b || (a.blocks.length === b.blocks.length && a.blocks.every((block, index) => block === b.blocks[index] || (block.id === b.blocks[index]!.id && JSON.stringify(block) === JSON.stringify(b.blocks[index]))));
}

/** `onStep` hears when undo took the last suggestion away, and when redo brought it back. */
export function createSuggestionUndo(own: Editor, onStep: (isUndone: boolean) => void = () => {}): SuggestionUndo {
  let last: SuggestedStep | null = null;
  let isUndone = false;
  /** Ends the watch of a run that failed or was cancelled, once the next one starts. */
  let stopWatching = (): void => {};

  /** The edit that undo or redo makes with the last suggestion, or null when it is the person's own step's turn. */
  function opsFor(command: string): readonly Operation[] | null {
    if (!last) return null;
    if (command === "undo" && !isUndone && isSameDoc(own.doc, last.after)) {
      const inverse = invertOperations(last.ops);
      return inverse.ok ? inverse.value : null;
    }
    return command === "redo" && isUndone && isSameDoc(own.doc, last.before) ? last.ops : null;
  }

  const editor: Editor = Object.create(own, {
    can: { value: (command: string, args?: Readonly<Record<string, unknown>>): boolean => opsFor(command) !== null || own.can(command, args) },
    run: {
      value: (...[command, args, options]: Parameters<Editor["run"]>): Result => {
        const ops = opsFor(command);
        if (!ops) return own.run(command, args, options);
        // Before the edit: the toolbar asks again while it is being applied.
        isUndone = !isUndone;
        const applied = own.apply({ ops, actor: last!.actor, addToHistory: false });
        if (applied.ok) {
          onStep(isUndone);
          return ok();
        }
        last = null;
        return own.run(command, args, options);
      },
    },
  });

  return {
    editor,
    watch(actor) {
      stopWatching();
      const before = own.doc;
      const ops: Operation[] = [];
      let isAlone = true;
      stopWatching = own.subscribe((change) => {
        if (!change.docChanged) return;
        if (change.actor.runId === actor.runId) ops.push(...change.transaction.ops);
        else isAlone = false;
      });
      return () => {
        stopWatching();
        if (!isAlone || ops.length === 0) return;
        last = { ops, actor, before, after: own.doc };
        isUndone = false;
        // No edit, but the Undo button can be pressed now.
        own.apply({ ops: [], actor, selectionAfter: own.selection, addToHistory: false });
      };
    },
  };
}
