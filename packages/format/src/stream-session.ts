import { fail, findBlock, findPlace, ok } from "@molat/engine";
import type { Block, BlockId, Doc, EditorController, MolatError, Operation, Result, SchemaSpec } from "@molat/engine";
import { createMarkdownStreamReader, type MarkdownStreamOptions, type MarkdownStreamReader } from "./markdown/stream.ts";

/** Where the streamed blocks go: after a block (its top-level ancestor, when it is nested), or after the block with the caret. */
export type StreamPlace = { readonly after: BlockId } | "caret";

export interface StreamSessionOptions extends Pick<MarkdownStreamOptions, "maxPendingLength" | "maxBlocks"> {
  /** The editor to insert into. Inserts and cancel are made as `controller.actor`, so the user's undo covers them. */
  readonly controller: EditorController;
  /** The schema the editor uses (`editor.schema.spec`). */
  readonly schema: SchemaSpec;
  /** Defaults to the caret. */
  readonly at?: StreamPlace;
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
  return ok(new Session(controller, reader, anchor.value));
}

class Session implements StreamSession {
  state: StreamState = "streaming";
  error: MolatError | undefined;
  readonly blockIds: BlockId[] = [];
  readonly #controller: EditorController;
  readonly #reader: MarkdownStreamReader;
  readonly #listeners = new Set<() => void>();
  /** The top-level block the next inserted block goes after; null for the start of the document. */
  #after: BlockId | null;
  /** The editor version right after this session's last insert, to tell whether anything else changed the document since. */
  #versionAfterInsert = -1;
  /** Whether every insert joined the one undo step. */
  #isOneStep = true;

  constructor(controller: EditorController, reader: MarkdownStreamReader, after: BlockId | null) {
    this.#controller = controller;
    this.#reader = reader;
    this.#after = after;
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
    const blocks = read.value;
    if (blocks.length > 0) {
      const doc = this.#controller.doc;
      let index = 0;
      if (this.#after !== null) {
        const place = findPlace(doc, this.#after);
        if (!place) return this.#fail({ code: "block_not_found", message: "The block the answer was being inserted after is gone.", fix: "Cancel the stream and start it again.", details: { blockId: this.#after } });
        index = place.index + 1;
      }
      const ops: Operation[] = blocks.map((block, i) => ({ type: "insert_block", parentId: null, index: index + i, block }));
      // Joins the undo step only when the last insert is the newest change.
      const joins = this.blockIds.length > 0 && this.#controller.version === this.#versionAfterInsert;
      const before = this.#controller.version;
      const applied = this.#controller.apply({ ops, actor: this.#controller.actor, ...(joins ? { joinPreviousStep: true } : {}) });
      if (!applied.ok) return this.#fail(applied.error);
      if (this.blockIds.length > 0 && !joins) this.#isOneStep = false;
      this.#versionAfterInsert = this.#controller.version === before + 1 ? this.#controller.version : -1;
      for (const block of blocks) this.blockIds.push(block.id);
      this.#after = blocks[blocks.length - 1]!.id;
    }
    this.#notify();
    return ok();
  }

  /** Undoes the session's one step when it is still the newest change, else removes the blocks it inserted. */
  #removeInserted(): Result {
    if (this.blockIds.length === 0) return ok();
    const controller = this.#controller;
    if (this.#isOneStep && controller.version === this.#versionAfterInsert) {
      const undone = controller.run("undo");
      if (undone.ok) return undone;
    }
    const ops: Operation[] = this.blockIds.filter((id) => findBlock(controller.doc, id) !== undefined).map((blockId) => ({ type: "remove_block", blockId }));
    if (ops.length === 0) return ok();
    const removed = controller.apply({ ops, actor: controller.actor });
    return removed.ok ? ok() : removed;
  }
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
