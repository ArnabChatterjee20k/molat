// How Molat Markdown writes comment anchors and suggestions: CriticMarkup-style spans, each closed
// by a metadata suffix that carries the id and author. See SPEC.md §9.
//
//   {++inserted++}{>>s:s1 a:user:ann<<}       insertion
//   {--deleted--}{>>s:s1 a:agent:claude<<}    deletion
//   {==anchored==}{>>t:t1<<}                  comment anchor
//
// A span is recognized only when it is complete: an opener, a closer of the same kind, and a
// well-formed suffix right after the closer. Anything else is plain text. The reader finds spans
// in one left-to-right pass per paragraph (see createReviewScanner), so its time is linear.
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK, isAuthor, isReviewId } from "@molat/engine";
import type { Actor, Mark } from "@molat/engine";
import { maxDepth } from "../draft.ts";
import { hasAttrs, mark } from "../inline.ts";

/** The longest suffix text between `{>>` and `<<}`; a mark whose suffix would be longer is written in the HTML fallback. */
export const maxMetaLength = 2048;

/** A span's opener or closer, as the reader sees it once the scan has set it aside. */
export interface ReviewToken {
  /** The text it was written as, restored when it ends up inside a link destination, title or alt text. */
  readonly source: string;
  /** Names the pair, so a closer closes exactly the opener the scan paired it with. */
  readonly name: string;
  /** The mark an opener starts; null for a closer. */
  readonly mark: Mark | null;
}

/** An opener and closer the scan paired, as offsets into the scanned text: `[openAt, openEnd)` and `[closeAt, closeEnd)`. */
export interface ReviewPair {
  readonly openAt: number;
  readonly openEnd: number;
  readonly closeAt: number;
  readonly closeEnd: number;
  readonly mark: Mark;
}

type SpanChar = "+" | "-" | "=";

const markOfChar: Readonly<Record<SpanChar, string>> = { "+": INSERTION_MARK, "-": DELETION_MARK, "=": COMMENT_MARK };

/** The characters of a span's opener `{++` and closer `++}`. */
function spanChar(type: string): SpanChar | null {
  if (type === INSERTION_MARK) return "+";
  if (type === DELETION_MARK) return "-";
  if (type === COMMENT_MARK) return "=";
  return null;
}

const isSpanChar = (char: string | undefined): char is SpanChar => char === "+" || char === "-" || char === "=";

// --- Writing ---

/** What an author's fields may be to be written without JSON: one word each. */
const plainWord = /^[A-Za-z0-9_.@+-]+$/;

function authorText(author: Actor): string {
  const { kind, id, model, runId } = author;
  if (plainWord.test(id) && (model === undefined || plainWord.test(model)) && (runId === undefined || plainWord.test(runId))) {
    return `${kind}:${id}${model === undefined ? "" : ` m:${model}`}${runId === undefined ? "" : ` r:${runId}`}`;
  }
  // `<`, `>` and `|` are written as escapes so the text holds no `<<}`, `{>>` or table pipe.
  const json = JSON.stringify({ kind, id, ...(model === undefined ? {} : { model }), ...(runId === undefined ? {} : { runId }) });
  return json.replace(/[<>|]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * The opener and closer a review mark is written with, or null when the span syntax cannot hold
 * it (other attrs, `extra`, an id or author the engine would not accept, or a suffix over
 * maxMetaLength): the writer then uses the HTML fallback.
 */
export function reviewMarkup(m: Mark): { open: string; close: string } | null {
  const char = spanChar(m.type);
  if (char === null || !m.attrs || hasAttrs(m.extra)) return null;
  const keys = Object.keys(m.attrs);
  let meta: string;
  if (m.type === COMMENT_MARK) {
    const thread = m.attrs.thread;
    if (keys.length !== 1 || !isReviewId(thread)) return null;
    meta = `t:${thread}`;
  } else {
    const { suggestion, author } = m.attrs;
    if (keys.length !== 2 || !isReviewId(suggestion) || !isAuthor(author)) return null;
    meta = `s:${suggestion} a:${authorText(author)}`;
  }
  if (meta.length > maxMetaLength) return null;
  return { open: `{${char}${char}`, close: `${char}${char}}{>>${meta}<<}` };
}

// --- Reading ---

function readAuthor(text: string): Actor | null {
  if (text.startsWith("{")) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
    // Rebuilt field by field, so nothing else the JSON held comes along.
    return isAuthor(value) ? withoutUndefined(value.kind, value.id, value.model, value.runId) : null;
  }
  const words = text.split(" ");
  const head = /^(user|agent|system):([A-Za-z0-9_.@+-]+)$/.exec(words[0]!);
  if (!head) return null;
  let at = 1;
  let model: string | undefined;
  let runId: string | undefined;
  if (words[at]?.startsWith("m:")) model = words[at++]!.slice(2);
  if (words[at]?.startsWith("r:")) runId = words[at++]!.slice(2);
  if (at !== words.length || (model !== undefined && !plainWord.test(model)) || (runId !== undefined && !plainWord.test(runId))) return null;
  const author = withoutUndefined(head[1] as Actor["kind"], head[2]!, model, runId);
  return isAuthor(author) ? author : null;
}

function withoutUndefined(kind: Actor["kind"], id: string, model: string | undefined, runId: string | undefined): Actor {
  return { kind, id, ...(model === undefined ? {} : { model }), ...(runId === undefined ? {} : { runId }) };
}

/** The mark of kind `type` that suffix text stands for, or null when it is not valid for that kind. */
export function readReviewMeta(type: string, meta: string): Mark | null {
  if (type === COMMENT_MARK) {
    const thread = /^t:([A-Za-z0-9_-]+)$/.exec(meta)?.[1];
    return isReviewId(thread) ? mark(COMMENT_MARK, { thread }) : null;
  }
  const found = /^s:([A-Za-z0-9_-]+) a:(.+)$/.exec(meta);
  const suggestion = found?.[1];
  if (!found || !isReviewId(suggestion)) return null;
  const author = readAuthor(found[2]!);
  // The author is a plain object of strings, which is a JSON value.
  return author ? mark(type, { suggestion, author: author as unknown as Record<string, string> }) : null;
}

/** A function that gives the first index at or after `from` where `needle` occurs, or -1. `from` must never go down between calls, which keeps all calls on one text linear. */
function nextOccurrence(text: string, needle: string): (from: number) => number {
  let found = -2;
  return (from) => {
    if (found === -1) return -1;
    if (found < from) found = text.indexOf(needle, from);
    return found;
  };
}

export interface ReviewScanner {
  /** The spans found so far, ordered by the position of their closers. */
  readonly pairs: readonly ReviewPair[];
  /**
   * Looks at `text[at]`, which the caller has found to be one of `{ + - =` outside code, HTML and
   * escapes, and returns the index of the last character it used: `at` itself when nothing starts there.
   * Calls must come with increasing `at`.
   */
  scan(at: number): number;
}

/**
 * A scanner for the spans in one paragraph's text. An opener waits on a stack for its kind (at most
 * maxDepth of them: more are text); a closer followed by a valid suffix takes the nearest opener of
 * its kind, so spans of one kind nest and spans of different kinds may overlap. Openers that never
 * find a closer, and closers without an opener or without a valid suffix, are text.
 *
 * The suffix is looked for with cursors that only move forward, and a suffix that holds another
 * `{>>` is refused, so the suffixes the scan reads never overlap: work stays linear however many
 * openers and closers the text holds.
 */
export function createReviewScanner(text: string): ReviewScanner {
  const stacks: Record<SpanChar, number[]> = { "+": [], "-": [], "=": [] };
  const pairs: ReviewPair[] = [];
  const nextEnd = nextOccurrence(text, "<<}");
  const nextStart = nextOccurrence(text, "{>>");
  return {
    pairs,
    scan(at) {
      const char = text[at];
      if (char === "{") {
        const kind = text[at + 1];
        if (isSpanChar(kind) && text[at + 2] === kind) {
          const stack = stacks[kind];
          if (stack.length < maxDepth) stack.push(at);
          return at + 2;
        }
        return at;
      }
      if (!isSpanChar(char) || text[at + 1] !== char || text[at + 2] !== "}" || !text.startsWith("{>>", at + 3)) return at;
      const stack = stacks[char];
      if (stack.length === 0) return at;
      const metaAt = at + 6;
      const metaEnd = nextEnd(metaAt);
      if (metaEnd === -1 || metaEnd - metaAt > maxMetaLength) return at;
      const inner = nextStart(metaAt);
      if (inner !== -1 && inner < metaEnd) return at;
      const meta = text.slice(metaAt, metaEnd);
      if (meta.includes("\n") || meta.includes("\r")) return at;
      const found = readReviewMeta(markOfChar[char], meta);
      if (!found) return at;
      const openAt = stack.pop()!;
      pairs.push({ openAt, openEnd: openAt + 3, closeAt: at, closeEnd: metaEnd + 3, mark: found });
      return metaEnd + 2;
    },
  };
}
