import { activeMarks, applyBefore, canRunCommand, commandNames, discardHistoryStep, isActive, runCommand } from "./commands.ts";
import type { CommandArgs, CommandName } from "./commands.ts";
import { createBlockId } from "./block-id.ts";
import { createSchema } from "./create-schema.ts";
import type { Schema } from "./create-schema.ts";
import { blockCommands, schemaWithBlocks } from "./custom-block.ts";
import type { BlockCommand, BlockDefinition } from "./custom-block.ts";
import { defaultSchemaSpec } from "./default-schema.ts";
import { findBlock } from "./doc-index.ts";
import type { EditorChange, EditorController, Rect, RunOptions } from "./editor-state.ts";
import type { Actor, Attrs, BlockId, Doc, Mark, Selection } from "./model.ts";
import type { Result, Transaction } from "./operation.ts";
import { fail, ok } from "./result.ts";
import { checkSelectionIn, selectionsEqual } from "./selection.ts";
import { addOperation, applyTransaction, createState, finishDraft, startDraft } from "./state.ts";
import type { AppliedTransaction, EditorState } from "./state.ts";

export interface EditorOptions {
  readonly schema?: Schema;
  /** Custom blocks (from `defineBlock`): added to the schema (or to the default one), with their commands. */
  readonly blocks?: readonly BlockDefinition[];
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
  /**
   * Applies a transaction from another replica, such as the sync binding's onRemoteTransaction,
   * with origin "remote": it may change content the schema doesn't know. Listeners hear it like
   * any other change.
   */
  applyRemote(transaction: Transaction): Result<Transaction>;
  /** Typed form of `run`. */
  command<N extends CommandName>(name: N, ...args: CommandArgs[N] extends undefined ? [] : [CommandArgs[N]]): Result;
}

const localUser: Actor = { kind: "user", id: "local" };

/** Creates a headless editor. Throws (with a code and fix) when the doc or selection is invalid. */
export function createEditor(options: EditorOptions = {}): Editor {
  const blocks = options.blocks ?? [];
  const schema = blocks.length ? createSchema(schemaWithBlocks(options.schema?.spec ?? defaultSchemaSpec, blocks)) : options.schema;
  const customCommands = blockCommands(blocks, [...commandNames, "paste"]);
  let state = createState({ ...(schema ? { schema } : {}), ...(options.doc ? { doc: options.doc } : {}), ...(options.selection ? { selection: options.selection } : {}) });
  const actor = options.actor ?? localUser;
  const now = options.now ?? Date.now;
  const listeners = new Set<(change: EditorChange) => void>();
  // Changes committed but not yet heard by every listener, in commit order.
  const undelivered: EditorChange[] = [];
  let isDelivering = false;

  /**
   * Commits a change and tells listeners. A change committed by a listener is applied at once but
   * heard after every listener has heard the change before it, so listeners hear changes in commit order.
   */
  function commit(previous: EditorState, applied: AppliedTransaction): void {
    state = applied.state;
    undelivered.push({
      transaction: applied.transaction,
      docChanged: applied.state.doc !== previous.doc,
      selectionChanged: !selectionsEqual(applied.state.selection, previous.selection),
      actor: applied.transaction.actor,
    });
    if (isDelivering) return;
    // A failing listener does not stop the others or undo the change; errors reach the outermost caller afterwards.
    const errors: unknown[] = [];
    isDelivering = true;
    try {
      for (let i = 0; i < undelivered.length; i++) {
        const change = undelivered[i]!;
        for (const listener of [...listeners]) {
          try {
            listener(change);
          } catch (error) {
            errors.push(error);
          }
        }
      }
    } finally {
      undelivered.length = 0;
      isDelivering = false;
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} editor listeners failed.`);
  }

  /**
   * Runs a custom block's command against the current state; `dryRun` leaves history alone. With
   * `before`, the command sees the doc after those ops, and both go in as one transaction.
   */
  function runBlockCommand(command: BlockCommand, name: string, args: Readonly<Record<string, unknown>> | undefined, dryRun: boolean, before?: RunOptions["before"]) {
    const current = state;
    let start = { doc: current.doc, selection: current.selection };
    if (before !== undefined) {
      const draft = startDraft(current, actor);
      const applied = applyBefore(draft, before);
      if (!applied.ok) return applied;
      const after = finishDraft(draft, { dryRun: true });
      if (!after.ok) return after;
      start = { doc: after.value.state.doc, selection: after.value.state.selection };
    }
    const context = {
      doc: start.doc,
      selection: start.selection,
      schema: current.schema,
      createBlockId: () => createBlockId((id) => findBlock(start.doc, id) !== undefined),
    };
    let edit;
    try {
      edit = command(context, args ?? {});
    } catch (error) {
      // A command is app code; a bug in it fails the command instead of the editor.
      return fail("command_failed", `Command "${name}" threw: ${error instanceof Error ? error.message : "a value that is not an Error"}.`, "Fix the command, or check its args.", { command: name });
    }
    if (typeof edit !== "object" || edit === null || typeof edit.ok !== "boolean") return fail("command_failed", `Command "${name}" did not return a Result.`, "Return ok({ ops }) or a failure.", { command: name });
    if (!edit.ok) return edit;
    if (typeof edit.value !== "object" || edit.value === null) return fail("command_failed", `Command "${name}" returned no edit.`, "Return ok({ ops }), with an empty ops list for no change.", { command: name });
    try {
      if (before === undefined) {
        const transaction: Transaction = { ops: edit.value.ops, actor, ...(edit.value.selectionAfter ? { selectionAfter: edit.value.selectionAfter } : {}) };
        return applyTransaction(current, transaction, { time: now(), dryRun });
      }
      return applyAfter(current, before, edit.value.ops, edit.value.selectionAfter, dryRun);
    } catch (error) {
      // Ops built by app code can hold values the engine never meant to see; nothing escapes run().
      return fail("command_failed", `Command "${name}" produced ops that could not be applied: ${error instanceof Error ? error.message : "unknown error"}.`, "Fix the command's ops.", { command: name });
    }
  }

  /** `before`, then a custom command's ops, as one transaction from `current`. */
  function applyAfter(current: EditorState, before: NonNullable<RunOptions["before"]>, ops: unknown, selectionAfter: Selection | undefined, dryRun: boolean) {
    if (!Array.isArray(ops)) return fail("invalid_transaction", "A transaction is { ops, actor }.", "Pass an object with an ops array and an actor.");
    const draft = startDraft(current, actor);
    const applied = applyBefore(draft, before);
    if (!applied.ok) return applied;
    for (let i = 0; i < ops.length; i++) {
      const result = addOperation(draft, ops[i]);
      if (!result.ok) return { ok: false as const, error: { ...result.error, details: { ...result.error.details, opIndex: i } } };
    }
    if (selectionAfter) {
      const valid = checkSelectionIn(draft.run.view, selectionAfter);
      if (!valid.ok) return valid;
      draft.selection = selectionAfter;
    }
    return finishDraft(draft, { time: now(), dryRun });
  }

  function run(name: string, args?: Readonly<Record<string, unknown>>, options?: RunOptions): Result {
    const previous = state;
    const before = options?.before;
    const custom = customCommands.get(name);
    if (custom) {
      const result = runBlockCommand(custom, name, args, false, before);
      if (!result.ok) return result;
      commit(previous, result.value);
      return ok();
    }
    const result = runCommand(previous, name, args, actor, { time: now(), ...(before !== undefined ? { before } : {}) });
    if (!result.ok) {
      if (result.error.code === "undo_conflict" || result.error.code === "redo_conflict") {
        state = discardHistoryStep(state, actor, result.error.code === "undo_conflict" ? "undo" : "redo");
      }
      return result;
    }
    commit(previous, result.value);
    return ok();
  }

  function applyFrom(origin: "local" | "remote", transaction: Transaction): Result<Transaction> {
    const previous = state;
    const result = applyTransaction(previous, transaction, { time: now(), origin });
    if (!result.ok) return result;
    commit(previous, result.value);
    return ok(result.value.transaction);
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
      const custom = customCommands.get(name);
      if (custom) return runBlockCommand(custom, name, args, true).ok;
      return canRunCommand(state, name, args, actor);
    },
    isActive(name: string, attrs?: Attrs) {
      return isActive(state, name, attrs);
    },
    activeMarks(): readonly Mark[] {
      return activeMarks(state);
    },
    apply(transaction: Transaction): Result<Transaction> {
      return applyFrom("local", transaction);
    },
    applyRemote(transaction: Transaction): Result<Transaction> {
      return applyFrom("remote", transaction);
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
