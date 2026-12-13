// The comments that delimit a block written with the fallback syntax (SPEC.md §4):
// `<!-- block:TYPE text b:PATH {attrs} extra:{extra} -->` … `<!-- /block:TYPE -->`, or `… /-->`
// for an atom block. Every part after the type is optional.
import { MAX_ATTR_NESTING } from "@molat/engine";
import type { JsonValue } from "@molat/engine";
import { readJsonObject } from "../tags.ts";

const bareType = /^[A-Za-z0-9_.:-]+$/;
const typeToken = String.raw`([A-Za-z0-9_.:-]+|"(?:[^"\\\n]|\\.)*")`;
const openerHead = new RegExp(String.raw`^\s*block:${typeToken}(\s+text(?=\s|$))?(?:\s+b:([A-Za-z0-9_/-]+))?`);
const closer = new RegExp(String.raw`^<!--\s*\/block:${typeToken}\s*-->$`);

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
  if (at !== inner.length) return null;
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
