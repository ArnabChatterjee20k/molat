// A custom block's `toHTML` as the visible content of its element. The element still carries `data-type` and
// `data-attrs`, which is what `fromHTML` reads (the content is ignored), so the rendition is only for other readers.
// The writer keeps it only when it is well-formed enough that it cannot end its element early: tags from a short
// list, double-quoted attributes, every tag closed in order, safe links, no event handlers.
import { isSafeHref, isSafeSrc } from "../url.ts";

/** The longest rendition kept, in characters. */
export const maxRenditionLength = 65_536;

/** The most tags a rendition may have open at once, so a document with renditions stays within the reader's nesting limit. */
export const maxRenditionDepth = 32;

const voidTags: ReadonlySet<string> = new Set(["br", "hr", "img"]);
const allowedTags: ReadonlySet<string> = new Set([
  ...voidTags, "a", "abbr", "b", "blockquote", "cite", "code", "div", "em", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "i", "li", "mark", "ol", "p", "pre", "s", "small", "span", "strong", "sub", "sup", "u", "ul",
]);
// A tag, closing tag or comment-free text up to the next `<`. Attributes may not contain `<` or `>`.
const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[a-zA-Z][a-zA-Z0-9-]*(?:="[^"<>]*")?)*)\s*(\/?)>/y;
const allowedAttributes: ReadonlySet<string> = new Set(["href", "src", "alt", "title", "class", "lang", "dir", "width", "height"]);
const attribute = /([a-zA-Z][a-zA-Z0-9-]*)(?:="([^"]*)")?/g;

/** The rendition when it is safe to put inside an element, else null. One pass, linear in its length. */
export function checkedRendition(html: unknown): string | null {
  if (typeof html !== "string" || html === "" || html.length > maxRenditionLength) return null;
  const open: string[] = [];
  let at = html.indexOf("<");
  if (at === -1) return html.includes(">") ? null : html;
  if (html.slice(0, at).includes(">")) return null;
  while (at !== -1) {
    tag.lastIndex = at;
    const match = tag.exec(html);
    if (!match) return null;
    const [whole, closing, rawName, attributes, selfClosing] = match as unknown as [string, string, string, string, string];
    const name = rawName.toLowerCase();
    if (!allowedTags.has(name)) return null;
    if (closing) {
      if (attributes !== "" || selfClosing || open.pop() !== name) return null;
    } else {
      if (!areSafeAttributes(attributes)) return null;
      if (!voidTags.has(name) && !selfClosing) {
        if (open.push(name) > maxRenditionDepth) return null;
      }
      // `<div/>` is an open tag to a browser, so only void elements may self-close.
      else if (selfClosing && !voidTags.has(name)) return null;
    }
    const next = html.indexOf("<", at + whole.length);
    if (html.slice(at + whole.length, next === -1 ? undefined : next).includes(">")) return null;
    at = next;
  }
  return open.length === 0 ? html : null;
}

function areSafeAttributes(attributes: string): boolean {
  for (const [, rawName, value] of attributes.matchAll(attribute)) {
    const name = rawName!.toLowerCase();
    if (!allowedAttributes.has(name)) return false;
    if (name === "href" && (value === undefined || !isSafeHref(value))) return false;
    if (name === "src" && (value === undefined || !isSafeSrc(value))) return false;
  }
  return true;
}
