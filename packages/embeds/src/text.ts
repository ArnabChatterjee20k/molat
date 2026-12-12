// Cleaning for every string that comes from a URL, a provider or a stored block.

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** True when `text` has no lone surrogate, so `encodeURIComponent` and UTF-8 encoders accept it. */
export function isWellFormed(text: string): boolean {
  return !LONE_SURROGATE.test(text);
}

/** At most `max` UTF-16 units of `text`, never ending on half of a surrogate pair. */
export function capLength(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** Plain text, safe to show: control and bidi-override characters removed, whitespace collapsed, at most `max` characters. */
export function cleanText(value: unknown, max = 300): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(new RegExp(LONE_SURROGATE, "g"), "\uFFFD").replace(CONTROL, "").replace(/\s+/g, " ").trim();
  if (text === "") return undefined;
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

/** An absolute http(s) URL without credentials, or undefined. Relative values resolve against `base`. */
export function cleanUrl(value: unknown, base?: string | URL): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(value.trim(), base);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  return url.href;
}

/** A positive finite number, or undefined. */
export function cleanNumber(value: unknown, max = 100_000): number | undefined {
  const number = typeof value === "string" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number <= 0 || number > max) return undefined;
  return number;
}

// A Map, not an object: names come from input and must not reach built-in properties.
const ENTITIES: ReadonlyMap<string, string> = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["nbsp", " "], ["mdash", "—"], ["ndash", "–"], ["hellip", "…"]]);

/** Decodes the HTML character references found in attribute values and text. */
export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (whole, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    }
    return ENTITIES.get(ref.toLowerCase()) ?? whole;
  });
}

/** One piece of HTML: a run of text, or a start or end tag with its source range. */
export type HtmlToken =
  | { readonly kind: "text"; readonly text: string; readonly start: number; readonly end: number; readonly rawTextOf?: string }
  | { readonly kind: "tag"; readonly name: string; readonly isEnd: boolean; readonly start: number; readonly end: number };

const RAW_TEXT = new Set(["script", "style", "title", "textarea"]);

/** Where the tag starting at `at` ends (index after ">"), or -1 when it never closes. Quotes count only as attribute values. */
function tagEnd(html: string, at: number): number {
  let quote = "";
  let afterEquals = false;
  for (let index = at; index < html.length; index++) {
    const char = html[index]!;
    if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char === ">") return index + 1;
    else if (char === "=") afterEquals = true;
    else if (afterEquals && (char === "\"" || char === "'")) quote = char;
    else if (!/\s/.test(char)) afterEquals = false;
  }
  return -1;
}

/**
 * Lowercases A-Z only. Unlike `toLowerCase`, the result has the same length as the input
 * ("İ" lowercases to two code units), so an index found in it is an index into the input.
 */
export function asciiLowercase(text: string): string {
  return text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/**
 * Splits HTML into text and tags in one forward pass, so time grows linearly with the input.
 * Comments are skipped. An unclosed comment or tag ends the input: nothing after it is read.
 * The content of script, style, title and textarea is one text token with `rawTextOf` set.
 */
export function* htmlTokens(html: string): Generator<HtmlToken> {
  const lower = asciiLowercase(html);
  let at = 0;
  let textStart = 0;
  while (true) {
    const open = html.indexOf("<", at);
    if (open < 0) {
      if (html.length > textStart) yield { kind: "text", text: html.slice(textStart), start: textStart, end: html.length };
      return;
    }
    if (html.startsWith("<!--", open)) {
      if (open > textStart) yield { kind: "text", text: html.slice(textStart, open), start: textStart, end: open };
      const close = html.indexOf("-->", open + 4);
      if (close < 0) return;
      at = textStart = close + 3;
      continue;
    }
    const isEnd = html[open + 1] === "/";
    const isDeclaration = !isEnd && (html[open + 1] === "!" || html[open + 1] === "?");
    let nameEnd = open + (isEnd ? 2 : 1);
    while (nameEnd < html.length && /[A-Za-z0-9-]/.test(html[nameEnd]!)) nameEnd++;
    const name = lower.slice(open + (isEnd ? 2 : 1), nameEnd);
    if (!isDeclaration && !/^[a-z]/.test(name)) {
      // A "<" that starts no tag (like "a < b" or "<3") stays part of the text run.
      at = open + 1;
      continue;
    }
    if (open > textStart) yield { kind: "text", text: html.slice(textStart, open), start: textStart, end: open };
    const end = tagEnd(html, nameEnd);
    if (end < 0) return;
    if (!isDeclaration) yield { kind: "tag", name, isEnd, start: open, end };
    at = textStart = end;
    if (!isEnd && RAW_TEXT.has(name)) {
      const close = lower.indexOf(`</${name}`, at);
      if (close < 0) return;
      if (close > at) yield { kind: "text", text: html.slice(at, close), start: at, end: close, rawTextOf: name };
      at = textStart = close;
    }
  }
}

/** Text content of an HTML fragment: tags dropped, scripts and styles skipped, entities decoded, cleaned. */
export function textOfHtml(html: string, max = 600): string | undefined {
  const parts: string[] = [];
  // The result is at most `max` characters; 100 KB of markup is far more than that needs.
  for (const token of htmlTokens(capLength(html, 100_000))) {
    if (token.kind === "tag") parts.push(" ");
    else if (token.rawTextOf !== "script" && token.rawTextOf !== "style") parts.push(token.text);
  }
  return cleanText(decodeEntities(parts.join("")), max);
}
