import { createBlockId, fail, findBlock, findPlace, ok } from "@molat/engine";
import type { Actor, Block, BlockId, Doc, EditorController, Inline, MolatError, Operation, Result, SchemaSpec, Transaction } from "@molat/engine";
import { asTaskItem, createPartsReader, type MarkdownPartsReader, type MarkdownStreamOptions, type StreamedPart } from "./markdown/stream.ts";
import { append } from "./append.ts";
import { asPlainBlocks } from "./insertable.ts";
import { holdsSuggestion, InsertedBlocks } from "./inserted-blocks.ts";
import type { Definition } from "./markdown/block-parser.ts";
import type { BlockEdit, Revision } from "./markdown/stream-references.ts";
import { planEdit, type ReplacedBlocks } from "./stream-revision.ts";

/** Where the streamed blocks go: after a block (its top-level ancestor, when it is nested), or after the block with the caret. */
export type StreamPlace = { readonly after: BlockId } | "caret";

export interface StreamSessionOptions extends Pick<MarkdownStreamOptions, "maxPendingLength" | "maxBlocks" | "blocks"> {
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
   * The blocks are suggested new, all under one suggestion for the whole answer: accepting it keeps the answer,
   * rejecting it removes the blocks. `cancel()` removes those nobody changed too, and that removal is not an undo step, so undo cannot bring a cancelled suggestion back.
   */
  readonly asSuggestion?: { readonly author: Actor };
}

/**
 * `streaming`: text is still arriving. `finished`: everything arrived and was inserted. `cancelled`:
 * what the stream inserted was taken out, except what someone had changed (`keptBlockIds`), by `cancel()` or, for an answer inserted
 * as a suggestion, because someone rejected it half way (noticed at the next `push` or `finish`, which return ok). `failed`: the stream or an insert failed; what was
 * finished before stays until `cancel()` takes it out, or undo does when it is the editor's own actor's and not a suggestion.
 */
export type StreamState = "streaming" | "finished" | "cancelled" | "failed";

/**
 * An AI answer arriving as Markdown, inserted into the document as it becomes complete blocks.
 * What the document can't hold is left out, or put in as plain text, and the answer goes on.
 * A reference link gets its address when the definition arrives; where someone changed the text by then, the definition is shown as text.
 * Only whole, schema-valid blocks are inserted, and a list grows item by item; the unfinished rest is `pending` plain text for the
 * UI to show. All inserts of a session are one undo step, as long as nothing else changes the document in between.
 * Inserted as suggestions, there is no undo step to join: the user's undo leaves the answer, and `cancel()` takes it out.
 */
export interface StreamSession {
  readonly state: StreamState;
  /** The received text that is not part of an inserted block yet. Empty once the session ends. */
  readonly pending: string;
  /** The top-level blocks inserted so far, in order. */
  readonly blockIds: readonly BlockId[];
  /** After the session was cancelled or taken out: what is still in the document of the blocks it inserted, because someone had changed them. */
  readonly keptBlockIds: readonly BlockId[];
  /** The error that failed the session, when `state` is `failed`. */
  readonly error: MolatError | undefined;
  /** Adds the next piece of text and inserts the blocks it finished. */
  push(text: string): Result;
  /** Ends the text: inserts the last block and closes an unclosed code fence. */
  finish(): Result;
  /**
   * Takes out what this session inserted. A block that someone changed, moved or joined with another since stays as it is,
   * whoever that was, and is in `keptBlockIds`: their words are in it. What someone typed in one that
   * goes, and arrives only later, stays as a line of its own. Works while streaming and after a failure.
   */
  cancel(): Result;
  /**
   * Takes a finished or failed answer out again because `by` asks for it, as one undo step of theirs. What someone changed
   * stays, as with `cancel()`. Fails when nothing is left that can go. After an undo it can be taken out again.
   */
  takeOut(by: Actor): Result;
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
  const reader = createPartsReader(options.schema, {
    isIdTaken: (id) => findBlock(controller.doc, id) !== undefined,
    ...(options.maxPendingLength !== undefined ? { maxPendingLength: options.maxPendingLength } : {}),
    ...(options.maxBlocks !== undefined ? { maxBlocks: options.maxBlocks } : {}),
    ...(options.blocks !== undefined ? { blocks: options.blocks } : {}),
  }, true);
  return ok(new Session(controller, options.schema, reader, anchor.value, options.asSuggestion?.author, options.actor));
}

/** What goes into the document together: further items of the list written last, then blocks after it. */
type InsertedPart = Pick<StreamedPart, "items" | "blocks">;

/** The errors of a document that doesn't take a block as it is. Any other says that nothing can go in. */
const refusals: ReadonlySet<string> = new Set(["schema_violation", "too_deep", "too_large", "invalid_operation"]);

class Session implements StreamSession {
  state: StreamState = "streaming";
  error: MolatError | undefined;
  readonly blockIds: BlockId[] = [];
  keptBlockIds: readonly BlockId[] = [];
  readonly #controller: EditorController;
  readonly #schema: SchemaSpec;
  readonly #reader: MarkdownPartsReader;
  readonly #listeners = new Set<() => void>();
  /** The top-level block the next inserted block goes after; null for the start of the document. */
  #after: BlockId | null;
  /** When the last block came in the place of others, those and the ones that came with it: an undo can take it out again. */
  #besideAfter: readonly BlockId[] = [];
  /** The block the answer started after; null for the start of the document. */
  readonly #anchor: BlockId | null;
  /** The list inserted last, which may get further items: its last item, and the type this session gave it. */
  #list: { readonly id: BlockId; readonly lastItem: BlockId | undefined; readonly type: string } | null = null;
  /** The document right after this session's last insert, to tell whether anything else changed it since (a selection change keeps the same document). */
  #docAfterInsert: Doc | null = null;
  /** Whether every insert joined the one undo step. */
  #isOneStep = true;
  /** The author when the answer is always a suggestion. */
  readonly #author: Actor | undefined;
  /** Who writes the answer directly, when not the editor's own actor. */
  readonly #writer: Actor | undefined;
  /** The one suggestion id of every block this session suggests. */
  readonly #suggestion = "s" + createBlockId();
  /** Whether some insert was a suggestion, so the user's undo does not hold the whole answer. */
  #hasSuggested = false;
  /** Whether some insert was not a suggestion. */
  #hasDirect = false;
  /** Whether someone's edit took out the last of what is suggested, as rejecting does. */
  #isTakenOut = false;
  readonly #inserted = new InsertedBlocks();
  /** Definitions to show once the list being written ends, as their links couldn't get the address. */
  #unplaced: Definition[] = [];
  /** Whether some block went in as plain text, because the document refused it. */
  #hasPlainText = false;
  /** Blocks that someone joined to another, which has their text now. */
  readonly #joined = new Map<BlockId, BlockId>();
  /** For text that an image parted from its line: the block of the line. It has that text when the edit wasn't made, or was undone. */
  readonly #partedFrom = new Map<BlockId, BlockId>();
  /** Whether the edit being applied is this session's own. */
  #isApplying = false;
  readonly #stopFollowing: () => void;
  /** The actor of inserts and removals made while suggesting: not the editor's own actor, whose edits suggestion mode would rewrite. */
  readonly #streamActor: Actor;

  constructor(controller: EditorController, schema: SchemaSpec, reader: MarkdownPartsReader, after: BlockId | null, author: Actor | undefined, writer: Actor | undefined) {
    this.#controller = controller;
    this.#schema = schema;
    this.#reader = reader;
    this.#after = after;
    this.#anchor = after;
    this.#author = author;
    this.#writer = writer;
    this.#streamActor = { kind: "system", id: `stream-${this.#suggestion}` };
    this.#stopFollowing = controller.subscribe(({ transaction, docChanged }) => {
      if (docChanged && !this.#isApplying) this.#follow(transaction.ops);
    });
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
    // A rejected answer was cancelled instead.
    if (result.ok && this.state === "streaming") {
      this.state = "finished";
      this.#stopFollowing();
      this.#notify();
    }
    return result;
  }

  cancel(): Result {
    if (this.state !== "streaming" && this.state !== "failed") return notStreaming(this.state);
    const removed = this.#removeInserted();
    if (!removed.ok) return removed;
    return this.#endCancelled();
  }

  takeOut(by: Actor): Result {
    if (this.state !== "finished" && this.state !== "failed") return fail("stream_not_finished", `The session is ${this.state}.`, "Cancel a streaming session. One that was cancelled has nothing left to take out.");
    const ops = this.#removalsIn(this.#controller.doc);
    if (ops.length === 0) return fail("nothing_to_take_out", "Nothing is left of the answer that nobody has changed.", "Edit the document instead.");
    const removed = this.#applyOwn({ ops, actor: by, keepsLateText: true });
    if (!removed.ok) return removed;
    this.keptBlockIds = this.#inserted.leftIn(this.#controller.doc);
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

  #endCancelled(): Result {
    this.state = "cancelled";
    this.#stopFollowing();
    this.keptBlockIds = this.#inserted.leftIn(this.#controller.doc);
    this.blockIds.length = 0;
    this.#notify();
    return ok();
  }

  /** Follows someone else's edit. */
  #follow(ops: readonly Operation[]): void {
    this.#inserted.follow(ops);
    for (const op of ops) if (op.type === "merge_block") this.#joined.set(op.blockId, op.intoBlockId);
    if (!this.#hasSuggested || this.state !== "streaming") return;
    const takesOut = ops.some((op) => {
      if (op.type === "remove_inline") return op.removed !== undefined && holdsSuggestion({ id: op.blockId, type: "", content: op.removed }, this.#suggestion);
      return op.type === "remove_block" && op.removed !== undefined && holdsSuggestion(op.removed.block, this.#suggestion);
    });
    if (takesOut) this.#isTakenOut = !this.#isSuggested();
  }

  /** Whether anything in the document is still suggested by this session. */
  #isSuggested(): boolean {
    return this.blockIds.some((id) => {
      const block = findBlock(this.#controller.doc, id);
      return block !== undefined && holdsSuggestion(block, this.#suggestion);
    });
  }

  /** Whether someone rejected the suggested answer: nothing of it is left in the document but what others put in its blocks. */
  #isRejected(): boolean {
    if (!this.#hasSuggested) return false;
    if (this.blockIds.every((id) => findBlock(this.#controller.doc, id) === undefined)) return true;
    return this.#isTakenOut && !this.#hasDirect && !this.#isSuggested();
  }

  #fail(error: MolatError): Result {
    this.state = "failed";
    this.error = error;
    this.#notify();
    return { ok: false, error };
  }

  /** Inserts what a reader call finished, then fails the session with the reader's error if there is one, or ends it when the answer was rejected. */
  #insert(read: StreamedPart): Result {
    if (this.#isRejected()) return this.#endCancelled();
    const put = this.#putWhatFits(read);
    if (!put.ok) return this.#fail(put.error);
    this.#unplaced.push(...read.unplaced, ...this.#revise(read.revisions));
    if (!read.isListOpen && this.#unplaced.length > 0) {
      const blocks = this.#reader.definitionBlocks([...new Set(this.#unplaced)]);
      this.#unplaced = [];
      const shown = this.#putWhatFits({ items: [], blocks });
      if (!shown.ok) return this.#fail(shown.error);
    }
    if (read.error) return this.#fail(read.error);
    this.#notify();
    return ok();
  }

  /**
   * Gives reference links written before the address that came after them, where nobody changed their block since.
   * Returns the definitions that some link didn't get.
   */
  #revise(revisions: readonly Revision[]): Definition[] {
    if (revisions.length === 0) return [];
    const doc = this.#controller.doc;
    const contentOps: Operation[] = [];
    const replacements: { readonly ops: readonly Operation[]; readonly replaces: ReplacedBlocks }[] = [];
    const tops = new Set<BlockId>();
    const unplaced: Definition[] = [];
    const selection = this.#controller.selection;
    const isInUse = (id: BlockId): boolean => selection.kind === "text" && (selection.head.blockId === id || selection.anchor.blockId === id);
    for (const { edits, definitions } of revisions) {
      const lost: BlockEdit[] = [];
      for (const edit of edits) {
        const planned = planEdit(doc, edit, isInUse);
        // A block that went in as plain text has another id. One that someone removed needs no address.
        if (planned.state === "gone" ? this.#hasPlainText || textBlocksOf(edit).some((id) => this.#joined.has(id) || this.#isTextInLine(id)) : planned.state === "changed") lost.push(edit);
        if (edit.type === "blocks") this.#noteParted(edit.before, edit.after);
        if (planned.state !== "possible") continue;
        if (planned.replaces) replacements.push({ ops: planned.ops, replaces: planned.replaces });
        else append(contentOps, planned.ops);
        if (planned.replaces?.parentId !== null) {
          const top = topIndexOf(doc, edit.type === "content" ? edit.blockId : edit.before[0]!.id);
          if (top !== undefined) tops.add(doc.blocks[top]!.id);
        }
      }
      append(unplaced, usedDefinitions(lost, definitions));
    }
    replacements.sort((a, b) => b.replaces.index - a.replaces.index);
    const ops = [...contentOps, ...replacements.flatMap((replacement) => replacement.ops)];
    if (ops.length === 0) return unplaced;
    const untouched = [...tops].filter((id) => this.#inserted.isUntouched(doc, id));
    // What someone typed in a line that is only an image now, and arrives later, stays as a line.
    const written = this.#write(ops, ops.some((op) => op.type === "remove_block"));
    if (!written.ok) return revisions.flatMap(({ definitions }) => definitions);
    const held = this.#docAfterInsert;
    if (held) for (const id of untouched) this.#inserted.update(findBlock(held, id)!);
    const atTop = replacements.filter(({ replaces: { parentId } }) => parentId === null);
    if (atTop.length > 0) this.#noteReplaced(atTop.map(({ replaces: replaced }) => ({ ...replaced, after: replaced.after.map((block) => (held && findBlock(held, block.id)) || block) })));
    return unplaced;
  }

  #noteParted(before: readonly Block[], after: readonly Block[]): void {
    const ids = new Set(before.map(({ id }) => id));
    let line: BlockId | undefined;
    for (const { id, content } of after) {
      if (ids.has(id)) line = content ? (this.#partedFrom.get(id) ?? id) : undefined;
      else if (content && line !== undefined) this.#partedFrom.set(id, line);
    }
  }

  /** Whether text that an image was to part from its line is still in it, with a link as it was written. */
  #isTextInLine(id: BlockId): boolean {
    const line = this.#partedFrom.get(id);
    const content = line === undefined ? undefined : findBlock(this.#controller.doc, line)?.content;
    return content?.some((inline) => "text" in inline && inline.text.includes("[")) ?? false;
  }

  /** The block that has the text of this one: another when someone joined them. */
  #withText(id: BlockId): BlockId {
    const seen = new Set<BlockId>();
    for (let into = this.#joined.get(id); into !== undefined && !seen.has(id) && !findBlock(this.#controller.doc, id); into = this.#joined.get(id)) {
      seen.add(id);
      id = into;
    }
    return id;
  }

  #noteReplaced(replaced: readonly ReplacedBlocks[]): void {
    this.#inserted.replace(replaced);
    const gone = new Map<BlockId, readonly BlockId[]>();
    for (const { before, after } of replaced) before.forEach((id, i) => gone.set(id, i === 0 ? after.map((block) => block.id) : []));
    const ids = this.blockIds.flatMap((id) => gone.get(id) ?? [id]);
    this.blockIds.length = 0;
    append(this.blockIds, ids);
    for (const { before, after } of replaced) {
      const last = after[after.length - 1];
      if (this.#after !== null && before.includes(this.#after)) {
        this.#after = last?.id ?? ids.at(-1) ?? this.#anchor;
        this.#besideAfter = [...before, ...after.map((block) => block.id)];
      }
      if (last && this.#list && before.includes(this.#list.id)) this.#list = { id: last.id, lastItem: last.children?.[last.children.length - 1]?.id, type: last.type };
    }
  }

  /**
   * Puts the items and blocks in the document. When it refuses them together, each half is tried alone, down to the ones
   * at fault: those go in as plain text. Fails only when the document takes that neither, so something else is wrong.
   */
  #putWhatFits(part: InsertedPart): Result {
    const put = this.#put(part);
    if (put.ok || !refusals.has(put.error.code)) return put;
    const { items, blocks } = part;
    if (items.length + blocks.length > 1) {
      const half = Math.ceil((items.length + blocks.length) / 2);
      const first = this.#putWhatFits({ items: items.slice(0, half), blocks: blocks.slice(0, Math.max(0, half - items.length)) });
      return first.ok ? this.#putWhatFits({ items: items.slice(half), blocks: blocks.slice(Math.max(0, half - items.length)) }) : first;
    }
    const item = items[0];
    const plain = this.#plain((item ?? blocks[0])!);
    this.#hasPlainText = true;
    if (item && plain.length > 0) {
      const asItem = this.#put({ items: [{ ...item, children: plain }], blocks: [] });
      if (asItem.ok || !refusals.has(asItem.error.code)) return asItem;
    }
    const asBlocks = plain.length > 0 ? this.#put({ items: [], blocks: plain }) : ok();
    // Items that come later had their place in what wasn't put in.
    if (!item || plain.length > 0) this.#list = null;
    return asBlocks.ok ? asBlocks : put;
  }

  /** The block's text, as blocks any document takes. */
  #plain(block: Block): Block[] {
    return asPlainBlocks(block, this.#schema, () => createBlockId((id) => findBlock(this.#controller.doc, id) !== undefined));
  }

  /** Puts the items and blocks in the document as they are, or changes nothing. */
  #put(part: InsertedPart): Result {
    const isSuggesting = this.#isSuggesting();
    const suggested = (block: Block): Block => (isSuggesting ? { ...block, suggestion: { kind: "insert", suggestion: this.#suggestion, author: authorOf(this.#suggestionAuthor()) } } : block);
    const doc = this.#controller.doc;
    const ops: Operation[] = [];
    let list = this.#list;
    // The list these items belong to couldn't go in, so they are text as well.
    const isListless = part.items.length > 0 && !list;
    const read = isListless ? { items: [], blocks: [...part.items.flatMap((item) => this.#plain(item)), ...part.blocks] } : part;
    /** The list that gets more items, when nobody has changed it. */
    let untouchedList: BlockId | null = null;
    if (read.items.length > 0 && list) {
      const further = furtherItems(doc, list, read.items);
      if (!further) return fail("block_not_found", "The list the answer was being written in is gone.", "Cancel the stream and start it again.", { blockId: list.id });
      ops.push(...further.retype);
      // Suggested themselves too: the engine counts an item put in a suggested list later as not new with it, and rejecting would keep it.
      further.items.forEach((item, i) => ops.push({ type: "insert_block", parentId: list!.id, index: further.index + i, block: suggested(item) }));
      if (this.#inserted.isUntouched(doc, list.id)) untouchedList = list.id;
      list = { id: list.id, lastItem: further.items[further.items.length - 1]!.id, type: further.type };
    }
    const blocks = read.blocks;
    let previous: BlockId | null = null;
    if (blocks.length > 0) {
      let index = 0;
      if (this.#after !== null) {
        const top = topIndexOf(doc, this.#withText(this.#after)) ?? this.#besideAfter.flatMap((id) => topIndexOf(doc, id) ?? []).at(-1);
        if (top === undefined) return fail("block_not_found", "The block the answer was being inserted after is gone.", "Cancel the stream and start it again.", { blockId: this.#after });
        index = top + 1;
        previous = doc.blocks[top]!.id;
      }
      blocks.forEach((block, i) => ops.push({ type: "insert_block", parentId: null, index: index + i, block: suggested(block) }));
      const last = blocks[blocks.length - 1]!;
      list = { id: last.id, lastItem: last.children?.[last.children.length - 1]?.id, type: last.type };
    }
    if (ops.length > 0) {
      const written = this.#write(ops);
      if (!written.ok) return written;
      if (isSuggesting) this.#hasSuggested = true;
      else this.#hasDirect = true;
      // As the editor holds them, unless someone answered the insert with an edit of their own, which is not what was put in.
      const asHeld = (id: BlockId): Block | undefined => this.#docAfterInsert ? findBlock(this.#docAfterInsert, id) : undefined;
      const grown = untouchedList === null ? undefined : asHeld(untouchedList);
      if (grown) this.#inserted.update(grown);
      for (const block of blocks) {
        this.blockIds.push(block.id);
        this.#inserted.add(asHeld(block.id) ?? suggested(block), previous);
        previous = block.id;
      }
      this.#list = isListless && part.blocks.length === 0 ? null : list;
      if (blocks.length > 0) {
        this.#after = blocks[blocks.length - 1]!.id;
        this.#besideAfter = [];
      }
    }
    return ok();
  }

  /** Applies the operations, as part of the session's undo step when nothing else changed the document since. */
  #write(ops: readonly Operation[], keepsLateText = false): Result {
    const isSuggesting = this.#isSuggesting();
    const joins = !isSuggesting && this.blockIds.length > 0 && this.#docAfterInsert === this.#controller.doc;
    const before = this.#controller.version;
    const applied = this.#applyOwn({ ops, actor: this.#actorFor(isSuggesting), ...(joins ? { joinPreviousStep: true } : {}), ...(keepsLateText ? { keepsLateText } : {}) });
    if (!applied.ok) return applied;
    if (!isSuggesting && this.blockIds.length > 0 && !joins) this.#isOneStep = false;
    this.#docAfterInsert = this.#controller.version === before + 1 ? this.#controller.doc : null;
    return ok();
  }

  #applyOwn(transaction: Transaction): Result<Transaction> {
    this.#isApplying = true;
    try {
      return this.#controller.apply(transaction);
    } finally {
      this.#isApplying = false;
    }
  }

  /** Takes out each inserted block that nobody changed. */
  #removalsIn(doc: Doc): Operation[] {
    return this.blockIds.filter((id) => this.#inserted.isUntouched(doc, id)).map((blockId) => ({ type: "remove_block", blockId }));
  }

  /** Undoes the session's one step when it is still the newest change, else removes the blocks it inserted that nobody changed. Removed directly, even in suggestion mode. */
  #removeInserted(): Result {
    if (this.blockIds.length === 0) return ok();
    const controller = this.#controller;
    if (this.#writer === undefined && this.#isOneStep && !this.#hasSuggested && controller.doc === this.#docAfterInsert) {
      const undone = controller.run("undo", undefined, { keepsLateText: true });
      if (undone.ok) return undone;
    }
    const ops = this.#removalsIn(controller.doc);
    if (ops.length === 0) return ok();
    // What was suggested must not come back through the person's undo, so the removal is not a history step.
    const removed = this.#applyOwn({ ops, actor: this.#actorFor(this.#writer === undefined && controller.isActive("suggesting")), keepsLateText: true, ...(this.#hasSuggested ? { addToHistory: false } : {}) });
    return removed.ok ? ok() : removed;
  }
}

/**
 * Where further items of a list go and what they become there: after the last one this session wrote, or at the end when
 * that is gone. `retype` makes a list that this session wrote without check boxes a task list once an item has one, as
 * the whole text reads. A list whose type someone changed keeps it. Null when the list is gone.
 */
function furtherItems(doc: Doc, written: { readonly id: BlockId; readonly lastItem: BlockId | undefined; readonly type: string }, items: readonly Block[]): { index: number; items: readonly Block[]; type: string; retype: Operation[] } | null {
  const list = findBlock(doc, written.id);
  if (!list) return null;
  const children = list.children ?? [];
  const last = children.findIndex((child) => child.id === written.lastItem);
  const index = last === -1 ? children.length : last + 1;
  const hasTask = items.some((item) => item.type === "task_item");
  if (list.type === "task_list") return { index, items: items.map(asTaskItem), type: list.type, retype: [] };
  if (hasTask && list.type === written.type) {
    const retype: Operation[] = [{ type: "set_block", blockId: list.id, blockType: "task_list", attrs: {} }];
    for (const child of children) retype.push({ type: "set_block", blockId: child.id, blockType: "task_item", attrs: { checked: false } });
    return { index, items: items.map(asTaskItem), type: "task_list", retype };
  }
  return { index, items: hasTask ? items.map(({ attrs: _attrs, ...item }) => ({ ...item, type: "list_item" })) : items, type: written.type, retype: [] };
}

/** The text blocks that an edit changes. */
const textBlocksOf = (edit: BlockEdit): BlockId[] => (edit.type === "content" ? [edit.blockId] : edit.before.flatMap(({ id, content }) => (content ? [id] : [])));

/** The definitions whose address is in what the edits would have written. */
function usedDefinitions(edits: readonly BlockEdit[], definitions: readonly Definition[]): Definition[] {
  if (edits.length === 0) return [];
  const addresses = new Set<unknown>();
  const stack: Block[] = [];
  const note = (content: readonly Inline[] | undefined): void => content?.forEach((inline) => inline.marks?.forEach((mark) => addresses.add(mark.attrs?.href)));
  for (const edit of edits) {
    if (edit.type === "content") note(edit.after);
    else append(stack, edit.after);
  }
  while (stack.length > 0) {
    const { content, attrs, children } = stack.pop()!;
    note(content);
    addresses.add(attrs?.src);
    if (children) append(stack, children);
  }
  return definitions.filter(({ url }) => addresses.has(url));
}

/** The index in the document's top-level blocks of the block, or of the top-level block that holds it; undefined when it is not in the document. */
function topIndexOf(doc: Doc, id: BlockId): number | undefined {
  let place = findPlace(doc, id);
  while (place && place.parentId !== null) place = findPlace(doc, place.parentId);
  return place?.index;
}

/** The actor with the fields a suggestion's author may have, and no others. */
function authorOf(actor: Actor): Actor {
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
      if (block.children) append(stack, block.children);
    }
  }
  return undefined;
}
