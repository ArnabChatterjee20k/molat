import { activeMarks, applyBefore, canRunCommand, commandNames, discardHistoryStep, isActive, runCommand, setHistoryStepAside } from "./commands.ts";
import type { CommandArgs, CommandName } from "./commands.ts";
import { createBlockId } from "./block-id.ts";
import { createSchema } from "./create-schema.ts";
import type { Schema } from "./create-schema.ts";
import { blockCommands, schemaWithBlocks } from "./custom-block.ts";
import type { BlockCommand, BlockDefinition } from "./custom-block.ts";
import { defaultSchemaSpec } from "./default-schema.ts";
import { actorKey, adoptSteps, nextStep } from "./history.ts";
import { findBlock } from "./doc-index.ts";
import type { EditorChange, EditorController, Rect, RunOptions } from "./editor-state.ts";
import type { Actor, Attrs, BlockId, Doc, Mark, Selection } from "./model.ts";
import type { MolatError, Result, Transaction } from "./operation.ts";
import { fail, ok } from "./result.ts";
import { checkSelectionIn, selectionsEqual } from "./selection.ts";
import { INSERTION_MARK, DELETION_MARK } from "./review.ts";
import { addEdit, applyTransaction, createState, finishDraft, startDraft } from "./state.ts";
import type { AppliedTransaction, Draft, EditorState, SuggestionMode, SuggestionRun } from "./state.ts";
import { createSuggestionMode, directCommands, isSameActor, runAfter } from "./suggest.ts";
import { repairTables } from "./table-commands.ts";
import { keepMovedText, type MovedText } from "./moved-text.ts";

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

/**
 * How many logged changes one undo or redo may look through again to get past steps with nothing left in the
 * document (about a quarter of a second): each such step looks through all that came after it.
 */
const EMPTY_STEPS_LIMIT = 35_000;

/** A headless editor: an EditorController over an EditorState, with no DOM. */
export interface Editor extends EditorController {
  readonly state: EditorState;
  readonly schema: Schema;
  readonly actor: Actor;
  /**
   * Applies a transaction from another replica, such as the sync binding's onRemoteTransaction,
   * with origin "remote": it may change content the schema doesn't know. Listeners hear it like
   * any other change, with `isRemote`.
   */
  applyRemote(transaction: Transaction): Result<Transaction>;
  /**
   * Makes what `from` did since the history was `since` long (`state.history.length`) one undo step of this editor's own
   * actor: for a change the person asked an agent for, once it is finished. The edits stay `from`'s. Returns false, and
   * changes nothing, when there is none or anyone else edited after its first step.
   */
  adoptSteps(from: Actor, since: number): boolean;
  /**
   * Repairs the tables whose cells concurrent edits or an outside merge left hidden, so their text can
   * be reached, as a change by `system:table-repair` that undo leaves alone. Changes nothing, and tells
   * no listener, when no table needs it. Call it after loading a doc that isn't shared; `bindEditor`
   * calls it for a shared one, on the clients that can write to it.
   */
  repairTables(): Result;
  /**
   * After a remote change moved text that was there `before` it into a line suggested as new, keeps that text when the
   * suggestion is rejected. A change by `system:suggestion-repair` that undo leaves alone; none, and no listener told,
   * when nothing needs it. `bindEditor` calls it on the clients that can write.
   */
  keepMovedText(before: Doc, moved: readonly MovedText[]): Result;
  /** Typed form of `run`. */
  command<N extends CommandName>(name: N, ...args: undefined extends CommandArgs[N] ? [CommandArgs[N]?] : [CommandArgs[N]]): Result;
}

/** The result of a command, with its transaction marked when the options ask to keep text that is still on its way. */
function withLateText(applied: AppliedTransaction, options: RunOptions | undefined): AppliedTransaction {
  return options?.keepsLateText === true ? { ...applied, transaction: { ...applied.transaction, keepsLateText: true } } : applied;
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
  // Suggestion mode: while on, this editor's own edits become suggestions. `typingRun` is where typed
  // text carries on the suggestion just made; it holds only while the document is still the one it ended in.
  let isSuggesting = false;
  let typingRun: { readonly run: SuggestionRun; readonly doc: Doc } | null = null;

  /** The suggestion mode for one transaction by `editedBy`, or undefined when its edits stay direct. */
  function modeFor(editedBy: Actor): SuggestionMode | undefined {
    if (!isSuggesting || !isSameActor(editedBy, actor)) return undefined;
    return createSuggestionMode(actor, typingRun && typingRun.doc === state.doc ? typingRun.run : null);
  }

  /** Remembers where typing carries on after a transaction made in `mode`. */
  function keepTypingRun(mode: SuggestionMode | undefined, doc: Doc): void {
    const run = mode ? runAfter(mode) : null;
    typingRun = run ? { run, doc } : null;
  }

  function hasReviewMarks(): boolean {
    return state.schema.marks.has(INSERTION_MARK) && state.schema.marks.has(DELETION_MARK);
  }

  /**
   * Commits a change and tells listeners. A change committed by a listener is applied at once but
   * heard after every listener has heard the change before it, so listeners hear changes in commit order.
   */
  function commit(previous: EditorState, applied: AppliedTransaction, isRemote = false): void {
    state = applied.state;
    undelivered.push({
      transaction: applied.transaction,
      docChanged: applied.state.doc !== previous.doc,
      selectionChanged: !selectionsEqual(applied.state.selection, previous.selection),
      actor: applied.transaction.actor,
      ...(isRemote ? { isRemote } : {}),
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
  function runBlockCommand(command: BlockCommand, name: string, args: Readonly<Record<string, unknown>> | undefined, dryRun: boolean, before?: RunOptions["before"], mode?: SuggestionMode) {
    const current = state;
    // With `before`, one draft holds those ops and then the command's: the command reads the doc between.
    const draft = before === undefined ? null : startDraft(current, actor);
    if (draft) {
      if (mode) draft.suggest = mode;
      const applied = applyBefore(draft, before);
      if (!applied.ok) return applied;
    }
    const start = draft ? { doc: draft.run.view.doc, selection: draft.selection ?? current.selection } : { doc: current.doc, selection: current.selection };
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
      if (!draft) {
        const transaction: Transaction = { ops: edit.value.ops, actor, ...(edit.value.selectionAfter ? { selectionAfter: edit.value.selectionAfter } : {}) };
        return applyTransaction(current, transaction, { time: now(), dryRun, ...(mode ? { suggesting: mode } : {}) });
      }
      return finishWith(draft, edit.value.ops, edit.value.selectionAfter, dryRun);
    } catch (error) {
      // Ops built by app code can hold values the engine never meant to see; nothing escapes run().
      return fail("command_failed", `Command "${name}" produced ops that could not be applied: ${error instanceof Error ? error.message : "unknown error"}.`, "Fix the command's ops.", { command: name });
    }
  }

  /** Adds a custom command's ops to the draft that already holds `before`, and finishes it as one transaction. */
  function finishWith(draft: Draft, ops: unknown, selectionAfter: Selection | undefined, dryRun: boolean) {
    if (!Array.isArray(ops)) return fail("invalid_transaction", "A transaction is { ops, actor }.", "Pass an object with an ops array and an actor.");
    for (let i = 0; i < ops.length; i++) {
      const result = addEdit(draft, ops[i]);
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
    if (name === "setSuggesting") return setSuggesting(args?.on);
    // A review command stays direct; runCommand still checks its `before` ops against the mode.
    const beforeMode = modeFor(actor);
    const mode = directCommands.has(name) ? undefined : beforeMode;
    const custom = customCommands.get(name);
    if (custom) {
      const result = runBlockCommand(custom, name, args, false, before, mode);
      if (!result.ok) return result;
      keepTypingRun(mode, result.value.state.doc);
      commit(previous, withLateText(result.value, options));
      return ok();
    }
    const attempt = () => runCommand(state, name, args, actor, { time: now(), ...(before !== undefined ? { before } : {}), ...(beforeMode ? { suggesting: beforeMode } : {}) });
    let result = attempt();
    if (!result.ok && (name === "undo" || name === "redo")) {
      let isDropped = false;
      let looksLeft = EMPTY_STEPS_LIMIT;
      while (!result.ok && ["undo_conflict", "redo_conflict", "schema_violation"].includes(result.error.code)) {
        // A step that no longer applies, or that would bring back what the document can't have now (bold in
        // what became code), is dropped: kept, it would block every step before it.
        // One that was only too much work still applies: it stays, and the steps before it go first (#833).
        const cause = result.error.details?.cause as MolatError | undefined;
        state = (cause?.code === "too_complex" ? setHistoryStepAside : discardHistoryStep)(state, actor, name);
        isDropped = true;
        // When nothing of it is left, there was nothing to take back: this press goes on to the step before it (#1287).
        const next = nextStep(state.history, actor, name);
        if (cause?.details?.isNothingLeft !== true || (next && (looksLeft -= state.history.length - next.end) < 0)) break;
        result = attempt();
      }
      // Nothing left to undo or redo: listeners hear it as a change with no edit, so a toolbar can follow.
      if (!result.ok && isDropped && !canRunCommand(state, name, undefined, actor)) announce();
    }
    if (!result.ok) return result;
    keepTypingRun(mode, result.value.state.doc);
    commit(previous, withLateText(result.value, options));
    return ok();
  }

  /** Turns suggestion mode on or off; listeners hear it as a change with no edit, so a toolbar can follow. */
  function setSuggesting(on: unknown): Result {
    if (typeof on !== "boolean") return fail("invalid_arguments", "setSuggesting: on must be true or false.", "Pass { on: true } or { on: false }.");
    if (on && !hasReviewMarks()) {
      return fail("suggestion_unsupported", "This schema has no insertion and deletion marks, so suggestion mode has nothing to suggest with.", "Use a schema that includes the review marks (the default schema does).");
    }
    if (on === isSuggesting) return ok();
    isSuggesting = on;
    typingRun = null;
    return announce();
  }

  /** Tells listeners of a change with no edit. */
  function announce(): Result {
    const previous = state;
    const result = applyTransaction(previous, { ops: [], actor, addToHistory: false }, { time: now() });
    if (!result.ok) return result;
    commit(previous, result.value);
    return ok();
  }

  function applyFrom(origin: "local" | "remote", transaction: Transaction): Result<Transaction> {
    const previous = state;
    // Only a local transaction by this editor's own actor is rewritten; a peer's never is.
    const mode = origin === "local" && typeof transaction === "object" && transaction !== null && typeof transaction.actor === "object" && transaction.actor !== null ? modeFor(transaction.actor) : undefined;
    const result = applyTransaction(previous, transaction, { time: now(), origin, ...(mode ? { suggesting: mode } : {}) });
    if (!result.ok) return result;
    keepTypingRun(mode, result.value.state.doc);
    commit(previous, result.value, origin === "remote");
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
      if (name === "setSuggesting") return typeof args?.on === "boolean" && (!args.on || hasReviewMarks());
      const mode = directCommands.has(name) ? undefined : modeFor(actor);
      const custom = customCommands.get(name);
      if (custom) return runBlockCommand(custom, name, args, true, undefined, mode).ok;
      return canRunCommand(state, name, args, actor, mode);
    },
    isActive(name: string, attrs?: Attrs) {
      if (name === "suggesting") return isSuggesting;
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
    adoptSteps(from: Actor, since: number): boolean {
      const history = actorKey(from) === actorKey(actor) ? null : adoptSteps(state.history, from, actor, since);
      if (!history) return false;
      state = { ...state, history };
      // Listeners hear it as a change with no edit, so a toolbar can follow.
      return announce().ok;
    },
    repairTables(): Result {
      const previous = state;
      const repaired = repairTables(previous);
      if (!repaired.ok) return repaired;
      if (repaired.value.transaction.ops.length > 0) commit(previous, repaired.value);
      return ok();
    },
    keepMovedText(before: Doc, moved: readonly MovedText[]): Result {
      const previous = state;
      const kept = keepMovedText(previous, before, moved);
      if (!kept.ok) return kept;
      if (kept.value.transaction.ops.length > 0) commit(previous, kept.value);
      return ok();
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
