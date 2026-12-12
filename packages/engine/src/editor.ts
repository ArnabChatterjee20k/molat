import { activeMarks, canRunCommand, discardHistoryStep, isActive, runCommand } from "./commands.ts";
import type { CommandArgs, CommandName } from "./commands.ts";
import type { Schema } from "./create-schema.ts";
import type { EditorChange, EditorController, Rect } from "./editor-state.ts";
import type { Actor, Attrs, BlockId, Doc, Mark, Selection } from "./model.ts";
import type { Result, Transaction } from "./operation.ts";
import { ok } from "./result.ts";
import { selectionsEqual } from "./selection.ts";
import { applyTransaction, createState } from "./state.ts";
import type { AppliedTransaction, EditorState } from "./state.ts";

export interface EditorOptions {
  readonly schema?: Schema;
  readonly doc?: Doc;
  readonly selection?: Selection;
  /** Who edits through `run`. Defaults to a local user. */
  readonly actor?: Actor;
  /** Clock for grouping typing into undo steps, in ms. Defaults to Date.now. */
  readonly now?: () => number;
}

/** A headless editor: an EditorController over an EditorState, with no DOM. */
export interface Editor extends EditorController {
  readonly state: EditorState;
  readonly schema: Schema;
  readonly actor: Actor;
  /** Typed form of `run`. */
  command<N extends CommandName>(name: N, ...args: CommandArgs[N] extends undefined ? [] : [CommandArgs[N]]): Result;
}

const localUser: Actor = { kind: "user", id: "local" };

/** Creates a headless editor. Throws (with a code and fix) when the doc or selection is invalid. */
export function createEditor(options: EditorOptions = {}): Editor {
  let state = createState({ ...(options.schema ? { schema: options.schema } : {}), ...(options.doc ? { doc: options.doc } : {}), ...(options.selection ? { selection: options.selection } : {}) });
  const actor = options.actor ?? localUser;
  const now = options.now ?? Date.now;
  const listeners = new Set<(change: EditorChange) => void>();

  function commit(previous: EditorState, applied: AppliedTransaction): void {
    state = applied.state;
    const change: EditorChange = {
      transaction: applied.transaction,
      docChanged: applied.state.doc !== previous.doc,
      selectionChanged: !selectionsEqual(applied.state.selection, previous.selection),
      actor: applied.transaction.actor,
    };
    // A failing listener does not stop the others or undo the change; its error reaches the caller afterwards.
    const errors: unknown[] = [];
    for (const listener of [...listeners]) {
      try {
        listener(change);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} editor listeners failed.`);
  }

  function run(name: string, args?: Readonly<Record<string, unknown>>): Result {
    const previous = state;
    const result = runCommand(previous, name, args, actor, { time: now() });
    if (!result.ok) {
      if (result.error.code === "undo_conflict" || result.error.code === "redo_conflict") {
        state = discardHistoryStep(state, actor, result.error.code === "undo_conflict" ? "undo" : "redo");
      }
      return result;
    }
    commit(previous, result.value);
    return ok();
  }

  const editor: Editor = {
    get state() {
      return state;
    },
    get doc() {
      return state.doc;
    },
    get selection() {
      return state.selection;
    },
    get version() {
      return state.version;
    },
    get schema() {
      return state.schema;
    },
    actor,
    run,
    command(name, ...args) {
      return run(name, args[0] as Readonly<Record<string, unknown>> | undefined);
    },
    can(name: string, args?: Readonly<Record<string, unknown>>) {
      return canRunCommand(state, name, args, actor);
    },
    isActive(name: string, attrs?: Attrs) {
      return isActive(state, name, attrs);
    },
    activeMarks(): readonly Mark[] {
      return activeMarks(state);
    },
    apply(transaction: Transaction): Result<Transaction> {
      const previous = state;
      const result = applyTransaction(previous, transaction, { time: now() });
      if (!result.ok) return result;
      commit(previous, result.value);
      return ok(result.value.transaction);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    rectOf(_target: Selection | BlockId): Rect | null {
      return null;
    },
    focus() {},
  };
  return editor;
}
