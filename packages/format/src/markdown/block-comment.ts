// The comments that delimit a block written with the fallback syntax (SPEC.md §4):
// `<!-- block:TYPE text b:PATH {attrs} extra:{extra} -->` … `<!-- /block:TYPE -->`, or `… /-->`
// for an atom block. Every part after the type is optional. And the comment that names a block written as Markdown:
// `<!-- b:PATH -->`. Either ends with the pending suggestions on the blocks it names (SPEC.md §9), if any:
// `suggestion:{…}` for the block itself, `suggestion^1:{…}` for the one it is the first block of, and so on.
import { MAX_ATTR_NESTING } from "@molat/engine";
import type { Block, BlockSuggestion, JsonValue } from "@molat/engine";
import { readSuggestion, writtenSuggestion } from "../block-suggestion.ts";
import { isPortableId } from "../ids.ts";
import { readJsonObject } from "../tags.ts";

const bareType = /^[A-Za-z0-9_.:-]+$/;
const typeToken = String.raw`([A-Za-z0-9_.:-]+|"(?:[^"\\\n]|\\.)*")`;
const openerHead = new RegExp(String.raw`^\s*block:${typeToken}(\s+text(?=\s|$))?(?:\s+b:([A-Za-z0-9_/-]+))?`);
const closer = new RegExp(String.raw`^<!--\s*\/block:${typeToken}\s*-->$`);

/** The blocks a comment names, by id, and what is suggested for them. */
export interface BlockNames {
  /** Block ids, outermost first; the last is the block the comment is on. Empty when only suggestions are written. */
  readonly idPath: string[];
  /** The pending suggestions, by how many levels above the comment's block the suggested block is. */
  readonly suggestions?: ReadonlyMap<number, BlockSuggestion>;
}

const idPathStart = /^<!--\s*(?:b:\s*([A-Za-z0-9_-]{1,64}(?:\s*\/\s*[A-Za-z0-9_-]{1,64})*)(?=\s|-->))?\s*/;

/** The names in `<!-- b:a/b/c suggestion:{…} -->`, or null when `html` is not such a comment. Linear in the comment. */
export function readNameComment(html: string): BlockNames | null {
  const text = html.trim();
  if (!text.endsWith("-->")) return null;
  const start = idPathStart.exec(text);
  if (!start || start[0].length > text.length - 3) return null;
  const inner = text.slice(0, -3);
  const suggestions = readSuggestions(inner, start[0].length);
  if (!suggestions || (start[1] === undefined && suggestions.size === 0)) return null;
  return { idPath: start[1]?.split("/").map((id) => id.trim()) ?? [], ...(suggestions.size > 0 ? { suggestions } : {}) };
}

/**
 * What names the blocks of `path` (outermost first) in a comment: ` b:a/b/c`, or "" when the last id is not
 * portable. Only ids after the last non-portable one are written: leaving one out of the middle would shift the outer ids by one.
 */
export function idsToken(path: readonly Block[]): string {
  const ids = path.slice(path.findLastIndex(({ id }) => !isPortableId(id)) + 1).map(({ id }) => id);
  return ids.length > 0 ? ` b:${ids.join("/")}` : "";
}

/** The suggestions on the blocks of `path` as a comment holds them, each with a space before it; "" when nothing is suggested. */
export function suggestionTokens(path: readonly Block[]): string {
  let tokens = "";
  for (let i = path.length - 1; i >= 0; i--) {
    const suggestion = writtenSuggestion(path[i]!);
    const level = path.length - 1 - i;
    if (suggestion) tokens += ` suggestion${level === 0 ? "" : `^${level}`}:${commentJson(suggestion)}`;
  }
  return tokens;
}

/**
 * JSON that reads back the same wherever a comment can stand: with nothing in it that ends the comment, a table cell
 * or a code fence's line, and nothing that is an escape, a character reference or a dollar sign that could close TeX there.
 */
function commentJson(value: unknown): string {
  const escaped = (char: string): string => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
  return JSON.stringify(value)
    .replace(/\\(["\\])/g, (_, char: string) => escaped(char))
    .replace(/[<>&|`$]/g, escaped);
}

/**
 * The suggestion tokens from `at` to the end of `text`; null when anything else is there. One whose JSON is not a
 * valid suggestion is left out. The first for a level counts.
 */
function readSuggestions(text: string, at: number): Map<number, BlockSuggestion> | null {
  const found = new Map<number, BlockSuggestion>();
  const token = /suggestion(?:\^([1-9]\d{0,2}))?:/y;
  for (at = skipSpaces(text, at); at < text.length; at = skipSpaces(text, at)) {
    token.lastIndex = at;
    const head = token.exec(text);
    const json = head && text[token.lastIndex] === "{" ? jsonObjectAt(text, token.lastIndex) : null;
    if (!json) return null;
    const suggestion = readSuggestion(text.slice(token.lastIndex, json.end));
    const level = Number(head![1] ?? 0);
    if (suggestion && !found.has(level)) found.set(level, suggestion);
    at = json.end;
  }
  return found;
}

/** A block type as a fallback comment writes it: bare, or as a JSON string when it has other characters. */
export function blockTypeToken(type: string): string {
  return bareType.test(type) ? type : JSON.stringify(type).replace(/>/g, "\\u003e");
}

/** What a fallback block's opening comment says. */
export interface BlockOpener {
  readonly type: string;
  /** Written with `text`: the block holds inline content, not child blocks. */
  readonly isText: boolean;
  readonly isSelfClosing: boolean;
  readonly idPath?: string[];
  readonly attrs?: Record<string, JsonValue>;
  readonly extra?: Record<string, JsonValue>;
  /** As in `BlockNames`. */
  readonly suggestions?: ReadonlyMap<number, BlockSuggestion>;
}

/**
 * The opener in one HTML comment, or null when it is not one. A JSON part that is not a JSON object
 * within the engine's attr limits is left out (the block is still read). Linear in the comment.
 */
export function readBlockOpener(html: string): BlockOpener | null {
  if (!html.startsWith("<!--") || !html.endsWith("-->")) return null;
  let inner = html.slice(4, -3);
  const isSelfClosing = inner.endsWith("/");
  if (isSelfClosing) inner = inner.slice(0, -1);
  const head = openerHead.exec(inner);
  if (!head) return null;
  const type = readType(head[1]!);
  if (type === null) return null;
  const opener: { -readonly [K in keyof BlockOpener]: BlockOpener[K] } = { type, isText: head[2] !== undefined, isSelfClosing };
  if (head[3]) opener.idPath = head[3].split("/").filter(Boolean);
  let at = skipSpaces(inner, head[0].length);
  if (inner[at] === "{") {
    const json = jsonObjectAt(inner, at);
    if (!json) return null;
    opener.attrs = json.isTooDeep ? undefined : readJsonObject(inner.slice(at, json.end));
    at = skipSpaces(inner, json.end);
  }
  if (inner.startsWith("extra:", at)) {
    at += "extra:".length;
    const json = inner[at] === "{" ? jsonObjectAt(inner, at) : null;
    if (!json) return null;
    opener.extra = json.isTooDeep ? undefined : readJsonObject(inner.slice(at, json.end));
    at = skipSpaces(inner, json.end);
  }
  const suggestions = readSuggestions(inner, at);
  if (!suggestions) return null;
  if (suggestions.size > 0) opener.suggestions = suggestions;
  if (!opener.attrs) delete opener.attrs;
  if (!opener.extra) delete opener.extra;
  return opener;
}

/** The type a closing comment names, or null when `html` is not one. */
export function readBlockCloser(html: string): string | null {
  const match = closer.exec(html);
  return match ? readType(match[1]!) : null;
}

function readType(token: string): string | null {
  if (!token.startsWith('"')) return token;
  try {
    return JSON.parse(token) as string;
  } catch {
    return null;
  }
}

function skipSpaces(text: string, at: number): number {
  while (at < text.length && /\s/.test(text[at]!)) at++;
  return at;
}

/**
 * Where the JSON object starting at `start` ends (just past its `}`), found by matching brackets
 * outside strings, and whether it nests deeper than the engine allows attrs to (such JSON is never
 * parsed); null when it doesn't close.
 */
function jsonObjectAt(text: string, start: number): { end: number; isTooDeep: boolean } | null {
  let depth = 0;
  let isTooDeep = false;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i++;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      if (++depth > MAX_ATTR_NESTING + 1) isTooDeep = true;
    } else if (char === "}" || char === "]") {
      if (--depth === 0) return { end: i + 1, isTooDeep };
    }
  }
  return null;
}
