import { isSafeImageUrl, isSafeLinkUrl, isTextRun } from "@molat/engine";
import type { Block, Inline } from "@molat/engine";
import { own } from "./own.ts";

// URL checks for documents, using the engine's allowlist. Readers drop unsafe URLs, writers never
// output them, validateDoc reports them. The parsers decode most character references before a
// check (mdast in link destinations, htmlparser2 in attributes), but some stay literal: Markdown
// leaves numeric ones without a `;`, block comments and JSON leave all of them. A browser would
// still decode those, so a URL must pass both as written and with references decoded.

/** Whether a link href may be kept: safe as written and with character references decoded. */
export function isSafeHref(href: string): boolean {
  return isSafeLinkUrl(href) && isSafeLinkUrl(decodeCharacterReferences(href));
}

/** Whether an image src may be kept: safe as written and with character references decoded. */
export function isSafeSrc(src: string): boolean {
  return isSafeImageUrl(src) && isSafeImageUrl(decodeCharacterReferences(src));
}

/**
 * Attr names that hold a URL, and the check for each. The schema has no way to declare an attr as a
 * URL, so any block, mark or atom attr with one of these names is checked.
 */
export const urlAttrs: Readonly<Record<string, (url: string) => boolean>> = { href: isSafeHref, url: isSafeHref, src: isSafeSrc };

/** Whether attrs hold a URL (by `urlAttrs`) that its check rejects. */
export function hasUnsafeUrl(attrs: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!attrs) return false;
  return Object.entries(urlAttrs).some(([name, isSafe]) => {
    const value = own(attrs, name);
    return typeof value === "string" && !isSafe(value);
  });
}

/**
 * The blocks with every unsafe URL taken out: a block or atom that carries one is dropped, and so is
 * a mark (its text stays). Writers run this first, so output is safe even for a document that never
 * went through a reader (JSON from an agent, operations, sync).
 */
export function withSafeUrls(blocks: readonly Block[]): Block[] {
  return blocks.flatMap((block): Block[] => {
    if (hasUnsafeUrl(block.attrs)) return [];
    if (block.children) return [{ ...block, children: withSafeUrls(block.children) }];
    if (!block.content) return [block];
    const content = block.content.flatMap((inline): Inline[] => {
      if (!isTextRun(inline) && hasUnsafeUrl(inline.attrs)) return [];
      if (!inline.marks?.some((m) => hasUnsafeUrl(m.attrs))) return [inline];
      const marks = inline.marks.filter((m) => !hasUnsafeUrl(m.attrs));
      const { marks: _dropped, ...rest } = inline;
      return [marks.length ? { ...rest, marks } : rest];
    });
    return [{ ...block, content }];
  });
}

/**
 * Numeric and the named character references that can spell a scheme or a separator, decoded the way
 * a browser does in an attribute: any letter case, any number of digits (so leading zeros cannot hide
 * one), and zero, surrogate or out-of-range code points as U+FFFD. `;` is optional for numeric
 * references and for `amp`, the only one of these names on HTML's legacy list; every other name needs
 * it, so `foo&colon=bar` stays a relative URL. One pass.
 */
function decodeCharacterReferences(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|(colon|sol|bsol|tab|newline|plus|period|num|quest|percnt);|(amp);?)/gi, (whole, hex?: string, decimal?: string, named?: string, legacy?: string) => {
    const name = named ?? legacy;
    if (name) return namedReferences.get(name.toLowerCase()) ?? whole;
    const code = codePointOf(hex ?? decimal!, hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "\ufffd";
  });
}

/** The value of a run of digits, or Infinity when it has more significant digits than any code point needs. */
function codePointOf(digits: string, radix: 16 | 10): number {
  const significant = digits.replace(/^0+/, "");
  return significant.length > 7 ? Infinity : significant === "" ? 0 : parseInt(significant, radix);
}

const namedReferences = new Map([
  ["colon", ":"], ["sol", "/"], ["bsol", "\\"], ["tab", "\t"], ["newline", "\n"], ["amp", "&"],
  ["plus", "+"], ["period", "."], ["num", "#"], ["quest", "?"], ["percnt", "%"],
]);
