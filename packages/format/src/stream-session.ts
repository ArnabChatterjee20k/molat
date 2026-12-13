import { createBlockId, fail, findBlock, findPlace, INSERTION_MARK, normalizeContent, ok } from "@molat/engine";
import type { Actor, Attrs, Block, BlockId, Doc, EditorController, Inline, Mark, MolatError, Operation, Result, SchemaSpec } from "@molat/engine";
import { createMarkdownStreamReader, type MarkdownStreamOptions, type MarkdownStreamReader } from "./markdown/stream.ts";

/** Where the streamed blocks go: after a block (its top-level ancestor, when it is nested), or after the block with the caret. */
export type StreamPlace = { readonly after: BlockId } | "caret";

export interface StreamSessionOptions extends Pick<MarkdownStreamOptions, "maxPendingLength" | "maxBlocks"> {
  /** The editor to insert into. Inserts and cancel are made as `controller.actor`, so the user's undo covers them. */
  readonly controller: EditorController;
  /** The schema the editor uses (`editor.schema.spec`). */
  readonly schema: SchemaSpec;
  /**
   * Who writes the answer, when it is not the editor's own actor: an agent writing directly into the
   * document while the person keeps typing. Inserts and cancel are made as this actor, so the person's
   * undo does not cover them, and the editor's suggestion mode (which only rewrites its own actor's edits)
   * does not turn them into suggestions. Use `asSuggestion` to make the answer a suggestion instead.
   */
  readonly actor?: Actor;
  /** Defaults to the caret. */
  readonly at?: StreamPlace;
  /**
   * Insert the answer as a suggestion by `author` (the agent), whether or not the editor is in
   * suggestion mode. Without it, the answer is a suggestion by `controller.actor` only while the
   * editor is in suggestion mode (checked at every insert, so toggling mid-stream works).
   *
   * Whole new blocks can't be suggested yet (engine #352), so the blocks are inserted directly and
   * their text carries one insertion suggestion for the whole answer: accepting it keeps the answer,
   * rejecting it removes the text and leaves the empty blocks. `cancel()` removes the blocks themselves, and that removal is not an undo step, so undo cannot bring a cancelled suggestion back.
   */
  readonly asSuggestion?: { readonly author: Actor };
}

/**
 * `streaming`: text is still arriving. `finished`: everything arrived and was inserted. `cancelled`:
 * everything the stream inserted was taken out. `failed`: the stream or an insert failed; what was
 * inserted before stays until `cancel()` or undo takes it out.
 */
export type StreamState = "streaming" | "finished" | "cancelled" | "failed";

/**
 * An AI answer arriving as Markdown, inserted into the document as it becomes complete blocks.
 * Only whole, schema-valid blocks are inserted; the unfinished rest is `pending` plain text for the
 * UI to show. All inserts of a session are one undo step, as long as nothing else changes the document in between.
 * Inserted as suggestions, there is no undo step to join: the user's undo leaves the answer, and `cancel()` takes it out.
 */
export interface StreamSession {
  readonly state: StreamState;
  /** The received text that is not part of an inserted block yet. Empty once the session ends. */
  readonly pending: string;
  /** The top-level blocks inserted so far, in order. */
  readonly blockIds: readonly BlockId[];
  /** The error that failed the session, when `state` is `failed`. */
  readonly error: MolatError | undefined;
  /** Adds the next piece of text and inserts the blocks it finished. */
  push(text: string): Result;
  /** Ends the text: inserts the last block and closes an unclosed code fence. */
  finish(): Result;
  /** Takes out everything this session inserted, so the document is as before it. Works while streaming and after a failure. */
  cancel(): Result;
  /**
   * Reads a stream of text pieces to its end, then finishes. Returns ok when the stream finished or
   * was cancelled, and the failure otherwise. Aborting `signal` cancels the session.
   */
  consume(stream: AsyncIterable<string>, signal?: AbortSignal): Promise<Result>;
  /** Calls `listener` whenever `pending`, `blockIds` or `state` changed. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void;
}

/** Starts a session. Fails when the place doesn't exist. Nothing is inserted until the first block is finished. */
export function startStreamSession(options: StreamSessionOptions): Result<StreamSession> {
  const { controller } = options;
  const anchor = anchorOf(controller, options.at ?? "caret");
  if (!anchor.ok) return anchor;
  const reader = createMarkdownStreamReader(options.schema, {
    isIdTaken: (id) => findBlock(controller.doc, id) !== undefined,
    ...(options.maxPendingLength !== undefined ? { maxPendingLength: options.maxPendingLength } : {}),
    ...(options.maxBlocks !== undefined ? { maxBlocks: options.maxBlocks } : {}),
  });
  return ok(new Session(controller, reader, options.schema, anchor.value, options.asSuggestion?.author, options.actor));
}

class Session implements StreamSession {
  state: StreamState = "streaming";
  error: MolatError | undefined;
  readonly blockIds: BlockId[] = [];
  readonly #controller: EditorController;
  readonly #reader: MarkdownStreamReader;
  readonly #schema: SchemaSpec;
  readonly #listeners = new Set<() => void>();
  /** The top-level block the next inserted block goes after; null for the start of the document. */
  #after: BlockId | null;
  /** The document right after this session's last insert, to tell whether anything else changed it since (a selection change keeps the same document). */
  #docAfterInsert: Doc | null = null;
  /** Whether every insert joined the one undo step. */
  #isOneStep = true;
  /** The author when the answer is always a suggestion. */
  readonly #author: Actor | undefined;
  /** Who writes the answer directly, when not the editor's own actor. */
  readonly #writer: Actor | undefined;
  /** The one suggestion id of every insertion this session made. */
  readonly #suggestion = "s" + createBlockId();
  /** Whether some insert was a suggestion, so the user's undo does not hold the whole answer. */
  #hasSuggested = false;
  /** The actor of inserts and removals made while suggesting: not the editor's own actor, whose edits suggestion mode would rewrite. */
  readonly #streamActor: Actor;

  constructor(controller: EditorController, reader: MarkdownStreamReader, schema: SchemaSpec, after: BlockId | null, author: Actor | undefined, writer: Actor | undefined) {
    this.#controller = controller;
    this.#schema = schema;
    this.#reader = reader;
    this.#after = after;
    this.#author = author;
    this.#writer = writer;
    this.#streamActor = { kind: "system", id: `stream-${this.#suggestion}` };
  }

  /** Whether the next edit is a suggestion. */
  #isSuggesting(): boolean {
    return this.#author !== undefined || (this.#writer === undefined && this.#controller.isActive("suggesting"));
  }

  /** Who the suggestion is by. */
  #suggestionAuthor(): Actor {
    return this.#author ?? this.#controller.actor;
  }

  /** The actor to apply an edit as: the editor's own, unless suggesting, when an edit by it would be rewritten. */
  #actorFor(isSuggesting: boolean): Actor {
    if (!isSuggesting) return this.#writer ?? this.#controller.actor;
    const author = this.#suggestionAuthor();
    return author.kind === this.#controller.actor.kind && author.id === this.#controller.actor.id ? this.#streamActor : author;
  }

  get pending(): string {
    return this.state === "streaming" ? this.#reader.pending : "";
  }

  push(text: string): Result {
    if (this.state !== "streaming") return notStreaming(this.state);
    return this.#insert(this.#reader.push(text));
  }

  finish(): Result {
    if (this.state !== "streaming") return notStreaming(this.state);
    const result = this.#insert(this.#reader.finish());
    if (result.ok) {
      this.state = "finished";
      this.#notify();
    }
    return result;
  }

  cancel(): Result {
    if (this.state !== "streaming" && this.state !== "failed") return notStreaming(this.state);
    const removed = this.#removeInserted();
    if (!removed.ok) return removed;
    this.state = "cancelled";
    this.blockIds.length = 0;
    this.#notify();
    return ok();
  }

  async consume(stream: AsyncIterable<string>, signal?: AbortSignal): Promise<Result> {
    const abort = () => void this.cancel();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (signal?.aborted) abort();
      for await (const text of stream) {
        if (this.state !== "streaming") break;
        const result = this.push(text);
        if (!result.ok) return result;
      }
    } catch (error) {
      if (this.state === "streaming") this.#fail({ code: "stream_failed", message: `The stream failed: ${error instanceof Error ? error.message : "unknown error"}.`, fix: "Retry the request. What arrived before the failure stays in the document; undo or cancel removes it." });
      return this.error ? { ok: false, error: this.error } : ok();
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    if (this.state === "streaming") return this.finish();
    return this.error ? { ok: false, error: this.error } : ok();
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }

  #fail(error: MolatError): Result {
    this.state = "failed";
    this.error = error;
    this.#notify();
    return { ok: false, error };
  }

  /** Inserts the blocks a reader call finished, or fails the session with its error. */
  #insert(read: Result<readonly Block[]>): Result {
    if (!read.ok) return this.#fail(read.error);
    const finished = read.value;
    if (finished.length > 0) {
      const doc = this.#controller.doc;
      let index = 0;
      if (this.#after !== null) {
        const top = topIndexOf(doc, this.#after);
        if (top === undefined) return this.#fail({ code: "block_not_found", message: "The block the answer was being inserted after is gone.", fix: "Cancel the stream and start it again.", details: { blockId: this.#after } });
        index = top + 1;
      }
      const isSuggesting = this.#isSuggesting();
      const blocks = isSuggesting ? finished.map((block) => this.#suggested(block)) : finished;
      const ops: Operation[] = blocks.map((block, i) => ({ type: "insert_block", parentId: null, index: index + i, block }));
      // Joins the undo step only when the last insert left the document as it is now.
      const joins = !isSuggesting && this.blockIds.length > 0 && this.#docAfterInsert === doc;
      const before = this.#controller.version;
      const applied = this.#controller.apply({ ops, actor: this.#actorFor(isSuggesting), ...(joins ? { joinPreviousStep: true } : {}) });
      if (!applied.ok) return this.#fail(applied.error);
      if (isSuggesting) this.#hasSuggested = true;
      else if (this.blockIds.length > 0 && !joins) this.#isOneStep = false;
      this.#docAfterInsert = this.#controller.version === before + 1 ? this.#controller.doc : null;
      for (const block of blocks) this.blockIds.push(block.id);
      this.#after = blocks[blocks.length - 1]!.id;
    }
    this.#notify();
    return ok();
  }

  /** The block with its text marked as this session's suggested insertion, where the block's schema allows the mark. */
  #suggested(block: Block): Block {
    const mark: Mark = { type: INSERTION_MARK, attrs: { suggestion: this.#suggestion, author: authorAttrs(this.#suggestionAuthor()) } };
    const allowed = Object.hasOwn(this.#schema.blocks, block.type) ? this.#schema.blocks[block.type]!.marks : undefined;
    const content = block.content && (allowed === undefined || allowed.includes(INSERTION_MARK))
      ? normalizeContent(block.content.map((inline): Inline => ("text" in inline ? { ...inline, marks: [...(inline.marks ?? []), mark] } : inline)))
      : block.content;
    const { children, ...rest } = block;
    return { ...rest, ...(content ? { content } : {}), ...(children ? { children: children.map((child) => this.#suggested(child)) } : {}) };
  }

  /** Undoes the session's one step when it is still the newest change, else removes the blocks it inserted. Removed directly, even in suggestion mode. */
  #removeInserted(): Result {
    if (this.blockIds.length === 0) return ok();
    const controller = this.#controller;
    if (this.#writer === undefined && this.#isOneStep && !this.#hasSuggested && controller.doc === this.#docAfterInsert) {
      const undone = controller.run("undo");
      if (undone.ok) return undone;
    }
    const ops: Operation[] = this.blockIds.filter((id) => findBlock(controller.doc, id) !== undefined).map((blockId) => ({ type: "remove_block", blockId }));
    if (ops.length === 0) return ok();
    // What was suggested must not come back through the person's undo, so the removal is not a history step.
    const removed = controller.apply({ ops, actor: this.#actorFor(this.#writer === undefined && controller.isActive("suggesting")), ...(this.#hasSuggested ? { addToHistory: false } : {}) });
    return removed.ok ? ok() : removed;
  }
}

/** The index in the document's top-level blocks of the block, or of the top-level block that holds it; undefined when it is not in the document. */
function topIndexOf(doc: Doc, id: BlockId): number | undefined {
  let place = findPlace(doc, id);
  while (place && place.parentId !== null) place = findPlace(doc, place.parentId);
  return place?.index;
}

function authorAttrs(actor: Actor): Attrs {
  return { kind: actor.kind, id: actor.id, ...(actor.model !== undefined ? { model: actor.model } : {}), ...(actor.runId !== undefined ? { runId: actor.runId } : {}) };
}

function notStreaming(state: StreamState): Result<never> {
  return fail("stream_not_active", `The stream is ${state}.`, "Start a new stream session.", { state });
}

/** The top-level block the stream goes after, or null for the start of the document. */
function anchorOf(controller: EditorController, at: StreamPlace): Result<BlockId | null> {
  const doc = controller.doc;
  let id: BlockId | undefined;
  if (at === "caret") {
    const selection = controller.selection;
    id = selection.kind === "text" ? selection.head.blockId : selection.blockIds[0];
  } else id = at.after;
  if (id === undefined) return ok(null);
  const top = topLevelBlockOf(doc, id);
  return top ? ok(top.id) : fail("block_not_found", `There is no block "${id}" to insert the answer after.`, "Pass the id of a block in the document.", { blockId: id });
}

function topLevelBlockOf(doc: Doc, id: BlockId): Block | undefined {
  if (findBlock(doc, id) === undefined) return undefined;
  for (const top of doc.blocks) {
    const stack: Block[] = [top];
    while (stack.length) {
      const block = stack.pop()!;
      if (block.id === id) return top;
      if (block.children) stack.push(...block.children);
    }
  }
  return undefined;
}
