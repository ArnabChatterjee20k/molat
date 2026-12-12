// HTML pieces shared by the Markdown and HTML formats: escaping, the tag used for each mark, and
// reading a single tag.
import { parseDocument } from "htmlparser2";
import type { Element } from "domhandler";
import type { Attrs, JsonValue, Mark } from "@molat/engine";
import { hasAttrs, mark } from "./inline.ts";

export function escapeHtmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** ` data-attrs='{"k":"v"}'`, or "" for no attrs. */
export function dataAttrs(attrs: Attrs | undefined): string {
  if (!hasAttrs(attrs)) return "";
  const json = JSON.stringify(attrs).replace(/&/g, "&amp;").replace(/'/g, "&#39;");
  return ` data-attrs='${json}'`;
}

/** The attrs in a `data-attrs` value, or undefined when it is missing or not a JSON object. */
export function readDataAttrs(value: string | undefined): Record<string, JsonValue> | undefined {
  if (value === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, JsonValue>) : undefined;
  } catch {
    return undefined;
  }
}

/** Marks written as an HTML tag in both formats, and the tags read as each mark. */
export const markTags: Readonly<Record<string, string>> = {
  bold: "strong",
  italic: "em",
  strike: "s",
  underline: "u",
  subscript: "sub",
  superscript: "sup",
  highlight: "mark",
  code: "code",
};

const tagMarks: Readonly<Record<string, string>> = {
  b: "bold",
  strong: "bold",
  i: "italic",
  em: "italic",
  s: "strike",
  del: "strike",
  strike: "strike",
  u: "underline",
  ins: "underline",
  sub: "subscript",
  sup: "superscript",
  mark: "highlight",
  code: "code",
};

/** Opening and closing tags for a mark in HTML (and in Markdown's HTML fallback). */
export function markHtml(m: Mark): { open: string; close: string } {
  const tag = markTags[m.type];
  if (m.type === "link" && typeof m.attrs?.href === "string") {
    const { href, title, ...rest } = m.attrs;
    const titleAttr = typeof title === "string" ? ` title="${escapeHtmlAttr(title)}"` : "";
    const extra = title !== undefined && typeof title !== "string" ? { ...rest, title } : rest;
    return { open: `<a href="${escapeHtmlAttr(href)}"${titleAttr}${dataAttrs(extra)}>`, close: "</a>" };
  }
  if (tag) return { open: `<${tag}${dataAttrs(m.attrs)}>`, close: `</${tag}>` };
  return { open: `<span data-mark="${escapeHtmlAttr(m.type)}"${dataAttrs(m.attrs)}>`, close: "</span>" };
}

/** The mark an element stands for (by tag or `data-mark`), or null. */
export function markOfElement(name: string, attribs: Readonly<Record<string, string>>): Mark | null {
  const extra = readDataAttrs(attribs["data-attrs"]);
  if (attribs["data-mark"]) return mark(attribs["data-mark"], extra);
  if (name === "a") {
    const href = attribs.href;
    if (href === undefined || !isSafeUrl(href)) return null;
    const attrs: Record<string, JsonValue> = { ...extra, href };
    if (attribs.title !== undefined) attrs.title = attribs.title;
    return mark("link", attrs);
  }
  const type = tagMarks[name];
  return type ? mark(type, extra) : null;
}

/** Atom written as `<span data-atom>`: the text inside is its label, for readers only. */
export function atomHtml(type: string, attrs: Attrs | undefined): string {
  const label = typeof attrs?.label === "string" ? escapeHtmlText(attrs.label) : "";
  return `<span data-atom="${escapeHtmlAttr(type)}"${dataAttrs(attrs)}>${label}</span>`;
}

/** Whether a link or image URL is safe to keep: not `javascript:`, `vbscript:` or (for links) `data:`. */
export function isSafeUrl(url: string, isImage = false): boolean {
  // Browsers ignore control characters and whitespace inside the scheme.
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url.replace(/[\u0000- \u007f]/g, ""))?.[1]?.toLowerCase();
  if (scheme === "javascript" || scheme === "vbscript") return false;
  if (scheme === "data") return isImage && /^data:image\//i.test(url.trim());
  return true;
}

/** Whether attrs hold an `href` or `src` that `isSafeUrl` rejects, wherever the attrs came from. */
export function hasUnsafeUrl(attrs: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!attrs) return false;
  return (typeof attrs.href === "string" && !isSafeUrl(attrs.href)) || (typeof attrs.src === "string" && !isSafeUrl(attrs.src, true));
}

/** Reads one opening tag such as `<span data-mark="x">`; null for closing tags, comments and text. */
export function readTag(html: string): { name: string; attribs: Record<string, string>; isClosing: false } | { name: string; isClosing: true } | null {
  const trimmed = html.trim();
  const closing = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>$/.exec(trimmed);
  if (closing) return { name: closing[1]!.toLowerCase(), isClosing: true };
  if (!/^<[a-zA-Z]/.test(trimmed)) return null;
  const element = parseDocument(trimmed).children.find((node): node is Element => node.type === "tag");
  return element ? { name: element.name, attribs: element.attribs, isClosing: false } : null;
}
