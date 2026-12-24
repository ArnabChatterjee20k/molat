import { createBlockId, ok, TOGGLE, withOwnColumns } from "@molat/engine";
import type { Block, BlockDefinition, BlockId, Inline, MolatError, Result, SchemaSpec } from "@molat/engine";
import { readBlockCloser, readBlockOpener } from "./block-comment.ts";
import { mayOpenMath, settlesMath } from "./math-span.ts";
import { unmatchedDetailsTags } from "./details.ts";
import { type Draft, finishDrafts, ReadFailure } from "../draft.ts";
import { insertableDrafts } from "../insertable.ts";
import { countBlocks, type PartReading, type Revision, StreamReferences } from "./stream-references.ts";
import { type Block as ParsedBlock, BlockParser, type Definition, UpcomingLines } from "./block-parser.ts";
import { readMarkdownPart } from "./read.ts";
import { own } from "../own.ts";

/** The most unfinished Markdown a stream reader holds, in UTF-16 code units, unless `maxPendingLength` says otherwise. */
export const DEFAULT_MAX_PENDING_LENGTH = 128 * 1024;
/** The most blocks one stream may produce, unless `maxBlocks` says otherwise. */
export const DEFAULT_MAX_STREAM_BLOCKS = 5_000;
/** Finished units wait until they add up to this much text, then are read together: one read per unit would cost more than the text. */
const READ_BATCH_LENGTH = 32 * 1024;

export interface MarkdownStreamOptions {
  /** Whether an id is already used in the document the blocks will join. Every block gets a fresh id; ids in the text are ignored. */
  readonly isIdTaken?: (id: BlockId) => boolean;
  /** Most unfinished text held. Past it, the reader fails with `stream_too_large`. */
  readonly maxPendingLength?: number;
  /** Most blocks the whole stream may produce, nested ones included. Past it, the reader fails with `stream_too_long`. */
  readonly maxBlocks?: number;
  /** The custom blocks of the schema, offered each paragraph of one line as in `fromMarkdown` (its `blocks` option). */
  readonly blocks?: readonly BlockDefinition[];
}

/**
 * Reads Markdown that arrives in pieces. Each call returns only blocks that are finished and valid
 * for the schema, never a partial one; the rest waits in `pending`. A call never throws: it returns
 * the same failures as `fromMarkdown`, plus `stream_too_large`, `stream_too_long` and `stream_finished`.
 * After a failure every later call returns that failure. A call that fails returns no blocks, also not those it had
 * finished; `startStreamSession` keeps them.
 */
export interface MarkdownStreamReader {
  /** Adds the next piece of text and returns the blocks it finished, in order. */
  push(text: string): Result<readonly Block[]>;
  /** Ends the stream and returns the rest: an unclosed code fence is closed and the last block is finished. */
  finish(): Result<readonly Block[]>;
  /** The text received but not yet part of a returned block, as it was written. */
  readonly pending: string;
}

/** Text that is finished but not read yet; `isListOpen` when it ends in a list that goes on after it. */
interface ReadyText {
  readonly text: string;
  readonly isListOpen: boolean;
}

/** What a call has finished so far. */
interface Finished {
  readonly items: Block[];
  readonly blocks: Block[];
}

/** What a call of a parts reader finished, in the order of the text: the items first, then the blocks. */
export interface StreamedPart {
  /** Further items of the list that the last block returned before was, when that list goes on. */
  readonly items: readonly Block[];
  readonly blocks: readonly Block[];
  /** What blocks returned before become, now that the definitions of their reference links are known. */
  readonly revisions: readonly Revision[];
  /** Definitions of links that were returned before and can't be revised: their address is to be shown as text. */
  readonly unplaced: readonly Definition[];
  /** Whether the last list goes on, so nothing can come after it yet. */
  readonly isListOpen: boolean;
  /** Why the text can't be read any further. What was finished before is in `items` and `blocks`. */
  readonly error: MolatError | null;
}

/** Reads like a `MarkdownStreamReader`, but gives a top-level list item by item, and a failing call still gives what it had finished. */
export interface MarkdownPartsReader {
  push(text: string): StreamedPart;
  finish(): StreamedPart;
  /** The definitions as a paragraph to show, a line for each; no block when there are none. */
  definitionBlocks(definitions: readonly Definition[]): Block[];
  readonly pending: string;
}

/**
 * A reader for streamed Markdown. The block parser says where a top-level block ends, so
 * the blocks are the ones `fromMarkdown` reads. A block is returned at the blank line after it, except that a list
 * waits for the next line to show it doesn't go on, and a code fence is returned at its closing line. A link
 * reference works when its definition comes before it or is read with it. A block that was returned before can't
 * change, so a definition that comes later is returned as a paragraph with its address (`startStreamSession` gives the link its address instead). Work and memory stay linear in the text
 * received, and the unfinished tail never passes `maxPendingLength`.
 */
export function createMarkdownStreamReader(schema: SchemaSpec, options: MarkdownStreamOptions = {}): MarkdownStreamReader {
  const reader = createPartsReader(schema, options, false);
  const blocksOf = ({ blocks, unplaced, error }: StreamedPart): Result<readonly Block[]> => (error ? { ok: false, error } : ok([...blocks, ...reader.definitionBlocks(unplaced)]));
  return {
    push: (text) => blocksOf(reader.push(text)),
    finish: () => blocksOf(reader.finish()),
    get pending() {
      return reader.pending;
    },
  };
}

/**
 * The reader behind `createMarkdownStreamReader`. With `isInserted`, for a document that is being edited: the items of a
 * top-level list come one by one, and the blocks hold nothing the schema doesn't know.
 */
export function createPartsReader(schema: SchemaSpec, options: MarkdownStreamOptions, isInserted: boolean): MarkdownPartsReader {
  const maxPending = options.maxPendingLength ?? DEFAULT_MAX_PENDING_LENGTH;
  const maxBlocks = options.maxBlocks ?? DEFAULT_MAX_STREAM_BLOCKS;
  const issued = new Set<BlockId>();
  const hasToggles = own(schema.blocks, TOGGLE)?.kind === "container";
  let produced = 0;

  // The unfinished unit: whole lines, each ending in "\n".
  let unit = "";
  let unitLength = 0;
  let isAfterBlank = false;
  // Fallback blocks (`<!-- block:TYPE -->`) and toggles (`<details>`) opened and not yet closed: blank lines inside them don't end the unit.
  let openBlocks = 0;
  // The unit nests too deep to follow. It is read, which gives the error, when a line comes after it.
  let isTooDeep = false;
  // The last, unfinished line.
  let tail = "";
  // Finished units, and finished items of a list that goes on, not read yet.
  let ready: ReadyText[] = [];
  let readyLength = 0;
  // Whether the last block returned is a list that the next text read goes on with.
  let isInList = false;
  let finished = false;
  let failure: MolatError | null = null;

  const noteDetails = (html: string): void => {
    if (hasToggles) for (const { isClosing } of unmatchedDetailsTags(html)) openBlocks = Math.max(0, openBlocks + (isClosing ? -1 : 1));
  };
  /** Counts the comments and tags that open and close fallback blocks and toggles. Nothing else of a closed block is needed. */
  const noteClosed = (block: ParsedBlock): null => {
    if (block.kind !== "html" || block.parent?.kind !== "document") return null;
    const html = block.lines.join("\n").trim();
    if (block.level !== 2) {
      noteDetails(html);
      return null;
    }
    const opener = readBlockOpener(html);
    if (opener) {
      if (!opener.isSelfClosing) openBlocks++;
    } else if (readBlockCloser(html) !== null) openBlocks = Math.max(0, openBlocks - 1);
    else noteDetails(html);
    return null;
  };
  const hasMath = own(schema.blocks, "math_block")?.kind === "atom";
  let parser = new BlockParser(noteClosed, hasMath);
  // Lines from one with a `$$` on, not followed yet: a later line shows whether it is ever closed.
  let held: string[] = [];
  let heldLength = 0;

  const readPart = (text: string, reading: PartReading) =>
    readMarkdownPart(text, schema, { maxLength: text.length, maxWork: Number.POSITIVE_INFINITY, blocks: options.blocks ?? [] }, { isInserted, definitionsOf: reading.definitionsOf, continued: reading.continued });
  const references = new StreamReferences({
    canRevise: isInserted,
    read: readPart,
    withFreshIds: (block) => withFreshIds(block, issued, options.isIdTaken),
    addBlocks: (count) => {
      if (produced + count > maxBlocks) return false;
      produced += count;
      return true;
    },
  });

  /** What a call returns. */
  const partOf = (out: Finished, error: MolatError | null): StreamedPart => {
    const revisions = references.revise(finished || error !== null);
    return { ...out, revisions, unplaced: references.takeUnplaced(), isListOpen: isInList && !finished && error === null, error };
  };

  const stop = (error: MolatError, out: Finished = { items: [], blocks: [] }): StreamedPart => {
    failure = error;
    unit = tail = "";
    ready = [];
    held = [];
    return partOf(out, error);
  };

  const isList = (block: Block | undefined): boolean => block !== undefined && own(schema.blocks, block.type)?.list === true;

  const readText = ({ text, isListOpen }: ReadyText, out: Finished): MolatError | null => {
    const reading = references.startReading();
    const read = readPart(text, reading);
    if (!read.ok) return read.error;
    const { blocks } = read.value;
    const goesOn = isInList && isList(blocks[0]);
    isInList = isListOpen && isList(blocks[blocks.length - 1]);
    // The first list only holds further items of the one before.
    const items = goesOn ? (blocks[0]!.children ?? []) : [];
    const starts = goesOn ? blocks.slice(1) : blocks;
    const given: Block[] = [];
    for (const [i, block] of [...items, ...starts].entries()) {
      produced += countBlocks([block]);
      if (produced > maxBlocks) {
        return { code: "stream_too_long", message: `The stream produced more than ${maxBlocks} blocks.`, fix: "Ask for a shorter answer, or raise maxBlocks.", details: { maxBlocks } };
      }
      const fresh = withFreshIds(block, issued, options.isIdTaken);
      given.push(fresh);
      const list = i < items.length ? out.blocks.length - 1 : null;
      if (list === null) out.blocks.push(fresh);
      else if (list === -1) out.items.push(fresh);
      else out.blocks[list] = withItem(out.blocks[list]!, fresh);
    }
    references.note(text, given.slice(0, items.length), given.slice(items.length), [...items, ...starts], reading);
    return null;
  };

  const readReady = (out: Finished): MolatError | null => {
    if (ready.length === 0) return null;
    const parts = ready;
    ready = [];
    readyLength = 0;
    const wasInList = isInList;
    const error = readText({ text: parts.map(({ text }) => text).join(""), isListOpen: parts[parts.length - 1]!.isListOpen }, out);
    if (error === null || error.code === "stream_too_long") return error;
    // One of them can't be read. Those before it are finished, and nothing is read after it.
    isInList = wasInList;
    for (const part of parts) {
      const partError = readText(part, out);
      if (partError) return partError;
    }
    return error;
  };

  const release = (text: string, isListOpen: boolean): void => {
    if (text !== "") ready.push({ text, isListOpen });
    readyLength += text.length;
    unit = "";
    unitLength = 0;
  };

  const endUnit = (): void => {
    // A blank line keeps the unit apart from the next one. At the end of the text it would be a line of an unclosed fence.
    release(unit === "" || isAfterBlank || finished ? unit : unit + "\n", false);
    isAfterBlank = false;
    openBlocks = 0;
    isTooDeep = false;
    parser = new BlockParser(noteClosed, hasMath);
  };

  /** Lets the block parser read the line. */
  const follow = (line: string, upcoming: UpcomingLines): void => {
    try {
      parser.addLine(line, upcoming);
    } catch (error) {
      if (!(error instanceof ReadFailure)) throw error;
      isTooDeep = true;
    }
  };

  const add = (line: string): MolatError | null => {
    unit += line + "\n";
    unitLength += line.length + 1;
    return unitLength > maxPending ? tooLarge(maxPending) : null;
  };

  const readLine = (line: string): MolatError | null => {
    if (!hasMath) return followLines([line], 1);
    if (held.length > 0) {
      held.push(line);
      heldLength += line.length + 1;
      if (unitLength + heldLength > maxPending) return tooLarge(maxPending);
      if (!settlesMath(line)) return null;
      // The last line can close what came before it and, when it doesn't, open TeX of its own.
      return followHeld(mayOpenMath(line) ? held.length - 1 : held.length);
    }
    if (parser.openTop?.kind === "fencedCode" || !mayOpenMath(line)) return followLines([line], 1);
    held = [line];
    heldLength = line.length + 1;
    return null;
  };

  /** Follows the first `count` of the held lines. */
  const followHeld = (count: number): MolatError | null => {
    const lines = held;
    held = lines.slice(count);
    heldLength = held.reduce((length, line) => length + line.length + 1, 0);
    return followLines(lines, count);
  };

  const followLines = (lines: readonly string[], count: number): MolatError | null => {
    const upcoming = new UpcomingLines(lines);
    for (let i = 0; i < count; i++) {
      upcoming.next = i + 1;
      const error = followLine(lines[i]!, upcoming);
      if (error) return error;
    }
    return null;
  };

  const followLine = (line: string, upcoming: UpcomingLines): MolatError | null => {
    if (isBlank(line)) {
      if (unit === "" || isTooDeep) return null;
      // More blank lines in a list say nothing new.
      if (isAfterBlank && !parser.isInLiteralText) return null;
      follow(line, upcoming);
      if (openBlocks === 0 && parser.openTop === null) {
        endUnit();
        return null;
      }
      isAfterBlank = true;
      return add(line);
    }
    if (isTooDeep) endUnit();
    const top = parser.openTop;
    // After a blank line, a list or indented code ends when a line doesn't go on with it.
    const mayEnd = isAfterBlank && openBlocks === 0 && (top?.kind === "list" || top?.kind === "indentedCode");
    const item = isInserted && openBlocks === 0 && top?.kind === "list" ? top.lastChild : null;
    follow(line, upcoming);
    // The line starts the list's next item, so the ones before it are finished.
    if (item && !isTooDeep && parser.openTop === top && top!.lastChild !== item) release(unit, true);
    if (mayEnd && parser.openTop !== top) {
      endUnit();
      follow(line, upcoming);
    }
    isAfterBlank = false;
    const error = add(line);
    if (!error && openBlocks === 0 && top?.kind === "fencedCode" && parser.openTop === null) endUnit();
    return error;
  };

  /** A line as it came may hold carriage returns that end lines of their own. */
  const readLines = (line: string): MolatError | null => {
    for (const part of line.endsWith("\r") ? line.slice(0, -1).split("\r") : line.split("\r")) {
      const error = readLine(part);
      if (error) return error;
    }
    return null;
  };

  const takeLines = (text: string, out: Finished): MolatError | null => {
    let from = 0;
    for (;;) {
      const newline = text.indexOf("\n", from);
      if (newline === -1) break;
      const line = tail + text.slice(from, newline);
      tail = "";
      const error = readLines(line);
      if (error) return error;
      if (readyLength >= READ_BATCH_LENGTH) {
        const readError = readReady(out);
        if (readError) return readError;
      }
      from = newline + 1;
    }
    tail += text.slice(from);
    return unitLength + heldLength + tail.length > maxPending ? tooLarge(maxPending) : null;
  };

  return {
    push(text) {
      if (failure) return stop(failure);
      if (finished) return stop(streamFinished());
      if (typeof text !== "string") return stop({ code: "invalid_arguments", message: "A stream piece is a string.", fix: "Pass the text the model sent." });
      const out: Finished = { items: [], blocks: [] };
      const error = takeLines(text, out);
      const readError = readReady(out);
      return error || readError ? stop((error ?? readError)!, out) : partOf(out, null);
    },
    finish() {
      if (failure) return stop(failure);
      if (finished) return stop(streamFinished());
      finished = true;
      const out: Finished = { items: [], blocks: [] };
      let error: MolatError | null = null;
      if (tail !== "") {
        const line = tail;
        tail = "";
        error = readLines(line);
      }
      error ??= followHeld(held.length);
      if (!error) endUnit();
      const readError = readReady(out);
      return error || readError ? stop((error ?? readError)!, out) : partOf(out, null);
    },
    definitionBlocks(definitions) {
      if (definitions.length === 0) return [];
      return finishDrafts(insertableDrafts([definitionsDraft(definitions, schema)], schema), schema, {}, true).map((block) => withFreshIds(block, issued, options.isIdTaken));
    },
    get pending() {
      return unit + held.map((line) => `${line}\n`).join("") + tail;
    },
  };
}

/** The definitions as they were written, a line for each, with their addresses as links. */
function definitionsDraft(definitions: readonly Definition[], schema: SchemaSpec): Draft {
  const lineEnd: Inline = own(schema.atoms, "hard_break") ? { type: "hard_break" } : { text: " " };
  const content = definitions.flatMap(({ writtenLabel, url, title }, i): Inline[] => [
    ...(i > 0 ? [lineEnd] : []),
    { text: `[${writtenLabel.replace(/\s+/g, " ").trim()}]: ` },
    { text: url, marks: [{ type: "link", attrs: { href: url } }] },
    ...(title ? [{ text: ` "${title.replace(/\s+/g, " ")}"` }] : []),
  ]);
  return { type: schema.defaultBlock, content };
}

function tooLarge(maxPending: number): MolatError {
  return {
    code: "stream_too_large",
    message: `More than ${maxPending} characters arrived without a finished block (an unclosed code fence, or a table or list that never ends).`,
    fix: "Stop the stream, or ask the model to close its code blocks and end its lists. Raise maxPendingLength only for trusted models.",
    details: { maxPendingLength: maxPending },
  };
}

function streamFinished(): MolatError {
  return { code: "stream_finished", message: "The stream has already finished.", fix: "Create a new reader for the next stream." };
}

function isBlank(line: string): boolean {
  for (let i = 0; i < line.length; i++) if (line[i] !== " " && line[i] !== "\t") return false;
  return true;
}

/** An item as an item of a task list, which all items are once one has a check box. */
export function asTaskItem(item: Block): Block {
  return item.type === "task_item" ? item : { ...item, type: "task_item", attrs: { checked: false } };
}

/** The list, which nothing else holds yet, with one more item. */
function withItem(list: Block, item: Block): Block {
  const isTask = item.type === "task_item";
  if (isTask && list.type !== "task_list") return { id: list.id, type: "task_list", children: [...(list.children ?? []).map(asTaskItem), item] };
  (list.children as Block[]).push(isTask || list.type !== "task_list" ? item : asTaskItem(item));
  return list;
}

/** The block with new ids all the way down: ids written in model text never reach the document. */
function withFreshIds(block: Block, issued: Set<BlockId>, isIdTaken: ((id: BlockId) => boolean) | undefined): Block {
  const id = createBlockId((candidate) => issued.has(candidate) || (isIdTaken?.(candidate) ?? false));
  issued.add(id);
  const { children, ...rest } = block;
  return children ? { ...rest, id, children: withOwnColumns(block, children.map((child) => withFreshIds(child, issued, isIdTaken))) } : { ...rest, id };
}
