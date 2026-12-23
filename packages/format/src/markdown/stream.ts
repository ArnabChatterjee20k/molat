import { createBlockId, ok, TOGGLE } from "@molat/engine";
import type { Block, BlockId, MolatError, Result, SchemaSpec } from "@molat/engine";
import { readBlockCloser, readBlockOpener } from "./block-comment.ts";
import { unmatchedDetailsTags } from "./details.ts";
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
}

/**
 * Reads Markdown that arrives in pieces. Each call returns only blocks that are finished and valid
 * for the schema, never a partial one; the rest waits in `pending`. A call never throws: it returns
 * the same failures as `fromMarkdown`, plus `stream_too_large`, `stream_too_long` and `stream_finished`.
 * After a failure every later call returns that failure.
 */
export interface MarkdownStreamReader {
  /** Adds the next piece of text and returns the blocks it finished, in order. */
  push(text: string): Result<readonly Block[]>;
  /** Ends the stream and returns the rest: an unclosed code fence is closed and the last block is finished. */
  finish(): Result<readonly Block[]>;
  /** The text received but not yet part of a returned block, as it was written. */
  readonly pending: string;
}

/**
 * A reader for streamed Markdown. A block is finished at a blank line, except that a list or quote
 * waits for the next line to show it doesn't go on, and a code fence waits for its closing line. A
 * table is finished at the blank line after its last row. Work and memory stay linear in the text
 * received, and the unfinished tail never passes `maxPendingLength`.
 */
export function createMarkdownStreamReader(schema: SchemaSpec, options: MarkdownStreamOptions = {}): MarkdownStreamReader {
  const maxPending = options.maxPendingLength ?? DEFAULT_MAX_PENDING_LENGTH;
  const maxBlocks = options.maxBlocks ?? DEFAULT_MAX_STREAM_BLOCKS;
  const issued = new Set<BlockId>();
  const hasToggles = own(schema.blocks, TOGGLE)?.kind === "container";
  let produced = 0;

  // The unfinished unit: whole lines, each ending in "\n".
  let unit = "";
  let unitLength = 0;
  // The unit has a list item or quote, so a blank line doesn't end it.
  let holdsOpen = false;
  let isAfterBlank = false;
  let fence: Fence | null = null;
  // Fallback blocks (`<!-- block:TYPE -->`) and toggles (`<details>`) opened and not yet closed: blank lines inside them don't end the unit.
  let openBlocks = 0;
  // Inside an HTML comment that started on an earlier line and has not reached its `-->`.
  let isInComment = false;
  // The last, unfinished line.
  let tail = "";
  // Finished units not read yet.
  let ready = "";
  let finished = false;
  let failure: MolatError | null = null;

  const stop = (error: MolatError): Result<readonly Block[]> => {
    failure = error;
    unit = tail = ready = "";
    return { ok: false, error };
  };

  const readReady = (out: Block[]): MolatError | null => {
    if (ready === "") return null;
    const text = ready;
    ready = "";
    const read = readMarkdownPart(text, schema, { maxLength: text.length, maxWork: Number.POSITIVE_INFINITY });
    if (!read.ok) return read.error;
    produced += countBlocks(read.value.blocks);
    if (produced > maxBlocks) {
      return { code: "stream_too_long", message: `The stream produced more than ${maxBlocks} blocks.`, fix: "Ask for a shorter answer, or raise maxBlocks.", details: { maxBlocks } };
    }
    for (const block of read.value.blocks) out.push(withFreshIds(block, issued, options.isIdTaken));
    return null;
  };

  const endUnit = (): void => {
    if (unit !== "") ready += unit + "\n";
    unit = "";
    unitLength = 0;
    holdsOpen = false;
    isAfterBlank = false;
    fence = null;
    openBlocks = 0;
    isInComment = false;
  };

  /** Follows the comment or toggle a line starts or ends: a fallback block's opener or closer, `<details>` or `</details>`, or a comment that goes on to the next line. */
  const followComments = (line: string): void => {
    if (isInComment) {
      if (line.includes("-->")) isInComment = false;
      return;
    }
    const text = line.trimEnd();
    let start = 0;
    while (start < text.length && start < 4 && text[start] === " ") start++;
    if (start > 3) return;
    if (hasToggles && /^<\/?details[\s/>]/i.test(text.slice(start, start + 10))) {
      // Blank lines inside a toggle don't end the unit either.
      for (const { isClosing } of unmatchedDetailsTags(text)) openBlocks = Math.max(0, openBlocks + (isClosing ? -1 : 1));
      return;
    }
    if (!text.startsWith("<!--", start)) return;
    if (!text.includes("-->", start + 4)) {
      isInComment = true;
      return;
    }
    const comment = text.slice(start);
    const opener = readBlockOpener(comment);
    if (opener) {
      if (!opener.isSelfClosing) openBlocks++;
    } else if (readBlockCloser(comment) !== null && openBlocks > 0) openBlocks--;
  };

  const add = (line: string): MolatError | null => {
    unit += line + "\n";
    unitLength += line.length + 1;
    return unitLength > maxPending ? tooLarge(maxPending) : null;
  };

  const readLine = (line: string): MolatError | null => {
    if (fence) {
      const error = add(line);
      if (!error && closesFence(line, fence)) {
        fence = null;
        if (openBlocks === 0) endUnit();
      }
      return error;
    }
    if (isInComment) {
      const error = add(line);
      followComments(line);
      return error;
    }
    if (isBlank(line)) {
      if (unit === "") return null;
      if (openBlocks > 0) return add(line);
      if (!holdsOpen) {
        endUnit();
        return null;
      }
      if (isAfterBlank) return null;
      isAfterBlank = true;
      return add(line);
    }
    if (isAfterBlank && !goesOnAfterBlank(line)) endUnit();
    const opened = fenceOf(line, holdsOpen);
    const error = add(line);
    if (!opened) followComments(line);
    if (opensAcrossBlank(line)) holdsOpen = true;
    isAfterBlank = false;
    if (opened) fence = opened;
    return error;
  };

  const takeLines = (text: string, out: Block[]): MolatError | null => {
    let from = 0;
    for (;;) {
      const newline = text.indexOf("\n", from);
      if (newline === -1) break;
      let line = tail + text.slice(from, newline);
      tail = "";
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const error = readLine(line);
      if (error) return error;
      if (ready.length >= READ_BATCH_LENGTH) {
        const readError = readReady(out);
        if (readError) return readError;
      }
      from = newline + 1;
    }
    tail += text.slice(from);
    return unitLength + tail.length > maxPending ? tooLarge(maxPending) : null;
  };

  return {
    push(text) {
      if (failure) return { ok: false, error: failure };
      if (finished) return stop(streamFinished());
      if (typeof text !== "string") return stop({ code: "invalid_arguments", message: "A stream piece is a string.", fix: "Pass the text the model sent." });
      const out: Block[] = [];
      const error = takeLines(text, out) ?? readReady(out);
      return error ? stop(error) : ok(out);
    },
    finish() {
      if (failure) return { ok: false, error: failure };
      if (finished) return stop(streamFinished());
      finished = true;
      const out: Block[] = [];
      let error: MolatError | null = null;
      if (tail !== "") {
        const line = tail.endsWith("\r") ? tail.slice(0, -1) : tail;
        tail = "";
        error = readLine(line);
      }
      endUnit();
      error ??= readReady(out);
      return error ? stop(error) : ok(out);
    },
    get pending() {
      return unit + tail;
    },
  };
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

interface Fence {
  readonly char: string;
  readonly length: number;
  /** Opened inside a list or quote, where the closing line may be indented any amount. */
  readonly anyIndent: boolean;
}

/** The fence a line opens: three or more backticks or tildes, indented at most three spaces unless `anyIndent`. */
function fenceOf(line: string, anyIndent: boolean): Fence | null {
  let start = 0;
  while (start < line.length && (line[start] === " " || line[start] === "\t")) start++;
  if (!anyIndent && indentColumns(line, start) > 3) return null;
  const char = line[start];
  if (char !== "`" && char !== "~") return null;
  let end = start;
  while (line[end] === char) end++;
  if (end - start < 3) return null;
  // A backtick fence's info string has no backtick.
  if (char === "`" && line.indexOf("`", end) !== -1) return null;
  return { char, length: end - start, anyIndent };
}

/** The width of the first `end` characters of a line, a tab reaching the next multiple of four. */
function indentColumns(line: string, end: number): number {
  let columns = 0;
  for (let i = 0; i < end; i++) columns += line[i] === "\t" ? 4 - (columns % 4) : 1;
  return columns;
}

/** A closing fence: the same character at least as many times, and nothing else; at the top level indented at most three spaces. */
function closesFence(line: string, fence: Fence): boolean {
  let start = 0;
  while (start < line.length && (line[start] === " " || line[start] === "\t")) start++;
  if (!fence.anyIndent && indentColumns(line, start) > 3) return false;
  let end = start;
  while (line[end] === fence.char) end++;
  if (end - start < fence.length) return false;
  for (let i = end; i < line.length; i++) if (line[i] !== " " && line[i] !== "\t") return false;
  return true;
}

function isBlank(line: string): boolean {
  for (let i = 0; i < line.length; i++) if (line[i] !== " " && line[i] !== "\t") return false;
  return true;
}

const listMarker = /^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const quoteMarker = /^ {0,3}>/;

/** Whether a line starts a list item or a quote, which can go on after a blank line. */
function opensAcrossBlank(line: string): boolean {
  return listMarker.test(line) || quoteMarker.test(line);
}

/** Whether a line after a blank line still belongs to the list or quote above it. */
function goesOnAfterBlank(line: string): boolean {
  return line.startsWith("  ") || line.startsWith("\t") || opensAcrossBlank(line);
}

function countBlocks(blocks: readonly Block[]): number {
  let count = 0;
  const stack = [...blocks];
  while (stack.length) {
    const block = stack.pop()!;
    count++;
    if (block.children) stack.push(...block.children);
  }
  return count;
}

/** The block with new ids all the way down: ids written in model text never reach the document. */
function withFreshIds(block: Block, issued: Set<BlockId>, isIdTaken: ((id: BlockId) => boolean) | undefined): Block {
  const id = createBlockId((candidate) => issued.has(candidate) || (isIdTaken?.(candidate) ?? false));
  issued.add(id);
  const { children, ...rest } = block;
  return children ? { ...rest, id, children: children.map((child) => withFreshIds(child, issued, isIdTaken)) } : { ...rest, id };
}
