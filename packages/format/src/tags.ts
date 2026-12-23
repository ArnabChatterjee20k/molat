// HTML pieces shared by the Markdown and HTML formats: escaping, the tag used for each mark, and
// reading a single tag.
import { parseDocument } from "htmlparser2";
import type { Element } from "domhandler";
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK, findAttrsProblem, isAuthor, isMediaType, isReviewId, isSafeMediaSrc, mediaName, mediaTypes } from "@molat/engine";
import type { Attrs, Block, JsonValue, Mark } from "@molat/engine";
import { hasAttrs, mark, runExtraMark, type Extra } from "./inline.ts";
import { own } from "./own.ts";
import { isSafeHref } from "./url.ts";

export function escapeHtmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeHtmlAttr(value: string): string {
  // Newlines too: inside Markdown, a raw newline in an attribute could start a new block.
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");
}

/** ` data-attrs='{"k":"v"}'`, or "" for no attrs. */
export function dataAttrs(attrs: Attrs | undefined): string {
  return jsonAttribute("data-attrs", attrs);
}

/** ` data-extra='{"k":"v"}'`, or "" for no extra. */
export function dataExtra(extra: Extra | undefined): string {
  return jsonAttribute("data-extra", extra);
}

export function jsonAttribute(name: string, value: Attrs | undefined): string {
  if (!hasAttrs(value)) return "";
  const json = JSON.stringify(value).replace(/&/g, "&amp;").replace(/'/g, "&#39;");
  return ` ${name}='${json}'`;
}

/**
 * The object in a JSON text from the input (`data-attrs`, `data-extra`, a fallback block comment),
 * or undefined when it is missing, not a JSON object, or past the engine's limits for attrs
 * (nesting and value count), which would make the engine refuse the document. Never throws.
 */
export function readJsonObject(value: string | undefined): Record<string, JsonValue> | undefined {
  if (value === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return findAttrsProblem(parsed as Record<string, unknown>) ? undefined : (parsed as Record<string, JsonValue>);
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

export const tagMarks: Readonly<Record<string, string>> = {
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
  const tag = own(markTags, m.type);
  const extra = dataExtra(m.extra);
  if (m.type === "link" && typeof m.attrs?.href === "string") {
    const { href, title, ...rest } = m.attrs;
    const titleAttr = typeof title === "string" ? ` title="${escapeHtmlAttr(title)}"` : "";
    const otherAttrs = title !== undefined && typeof title !== "string" ? { ...rest, title } : rest;
    return { open: `<a href="${escapeHtmlAttr(href)}"${titleAttr}${dataAttrs(otherAttrs)}${extra}>`, close: "</a>" };
  }
  if (tag) return { open: `<${tag}${dataAttrs(m.attrs)}${extra}>`, close: `</${tag}>` };
  return { open: `<span data-mark="${escapeHtmlAttr(m.type)}"${dataAttrs(m.attrs)}${extra}>`, close: "</span>" };
}

/** Tags around a text run that carries `extra`: `<span data-extra>`. */
export function runExtraHtml(extra: Extra): { open: string; close: string } {
  return { open: `<span${dataExtra(extra)}>`, close: "</span>" };
}

/**
 * The mark an element stands for (by tag or `data-mark`), or null. A `<span data-extra>` with no
 * mark stands for the `extra` of the text inside it (see runExtraMark).
 */
export function markOfElement(name: string, attribs: Readonly<Record<string, string>>): Mark | null {
  const attrs = readJsonObject(attribs["data-attrs"]);
  const extra = readJsonObject(attribs["data-extra"]);
  // The editor's own copy names the mark of a link too, and says where it goes in `href`.
  const isLink = name === "a" && attribs.href !== undefined && attribs["data-mark"] === "link";
  if (attribs["data-mark"] !== undefined && !isLink) return mark(attribs["data-mark"], attrs, extra);
  const review = reviewMarkOfElement(name, attribs, extra);
  if (review) return review;
  if (name === "a") {
    const href = attribs.href;
    if (href === undefined || !isSafeHref(href)) return null;
    const linkAttrs: Record<string, JsonValue> = { ...attrs, href };
    if (attribs.title !== undefined) linkAttrs.title = attribs.title;
    return mark("link", linkAttrs, extra);
  }
  const type = own(tagMarks, name);
  if (type) return mark(type, attrs, extra);
  return name === "span" && hasAttrs(extra) && attribs["data-atom"] === undefined ? runExtraMark(extra) : null;
}

/**
 * The review mark an element written by toHTML stands for: `<ins data-suggestion data-author>`,
 * `<del data-suggestion data-author>` and `<span data-comment>`, or null. Readers drop these marks
 * unless asked to keep them (see ReadOptions.keepReviewMarks); a plain `<ins>` or `<del>` is not one.
 */
function reviewMarkOfElement(name: string, attribs: Readonly<Record<string, string>>, extra: Extra | undefined): Mark | null {
  if (name === "span" && attribs["data-comment"] !== undefined) return mark(COMMENT_MARK, { thread: attribs["data-comment"] }, extra);
  if ((name === "ins" || name === "del") && attribs["data-suggestion"] !== undefined) {
    const author = readJsonObject(attribs["data-author"]);
    return mark(name === "ins" ? INSERTION_MARK : DELETION_MARK, author ? { suggestion: attribs["data-suggestion"], author } : { suggestion: attribs["data-suggestion"] }, extra);
  }
  return null;
}

/** The compact HTML a review mark is written as, or null when it has other attrs or `extra` (it then uses `<span data-mark>`). */
export function reviewMarkHtml(m: Mark): { open: string; close: string } | null {
  if (hasAttrs(m.extra) || !m.attrs) return null;
  const keys = Object.keys(m.attrs);
  const { thread, suggestion, author } = m.attrs;
  if (m.type === COMMENT_MARK && keys.length === 1 && isReviewId(thread)) {
    return { open: `<span data-comment="${escapeHtmlAttr(thread)}">`, close: "</span>" };
  }
  if ((m.type === INSERTION_MARK || m.type === DELETION_MARK) && keys.length === 2 && isReviewId(suggestion) && isAuthor(author)) {
    const tag = m.type === INSERTION_MARK ? "ins" : "del";
    return { open: `<${tag} data-suggestion="${escapeHtmlAttr(suggestion)}"${jsonAttribute("data-author", author as unknown as Attrs)}>`, close: `</${tag}>` };
  }
  return null;
}

/** Whether a block is a video, a sound or a file with an address its element may name. */
export function isMediaBlock(block: Block): boolean {
  return isMediaType(block.type) && !block.content && !block.children && typeof block.attrs?.src === "string" && block.attrs.src !== "" && isSafeMediaSrc(block.attrs.src);
}

/**
 * A media block (see isMediaBlock) as its element, on one line: `<video src controls>`, `<audio src controls>` or
 * `<a href download>`. A player holds a link to its file, for where players aren't shown; readers skip it. What HTML has
 * no attribute for goes in data-attrs. `identity` is what else its opening tag says.
 */
export function mediaHtml(block: Block, identity = ""): string {
  const { src, name, ...rest } = block.attrs as { src: string; name?: JsonValue };
  const address = escapeHtmlAttr(src);
  // A name that could read as another is saved under its plain form; the exact one is kept beside it.
  const plain = typeof name === "string" ? mediaName({ name }) : "";
  const isWhole = name === undefined || (plain !== "" && plain === name);
  const kept = dataAttrs((isWhole ? rest : { ...rest, name }) as Attrs);
  const label = escapeHtmlText(mediaName(block.attrs) || mediaTypes[block.type as keyof typeof mediaTypes]);
  const given = escapeHtmlAttr(plain);
  if (block.type === "file_download") return `<a${identity} href="${address}" download${given && `="${given}"`} rel="noopener"${kept}>${label}</a>`;
  const player = block.type === "audio_player" ? "audio" : "video";
  return `<${player}${identity} src="${address}"${given && ` title="${given}"`} controls${kept}><a href="${address}">${label}</a></${player}>`;
}

/** Atom written as `<span data-atom>`: what is inside (its label, unless `shown` is given) is for readers only. */
export function atomHtml(type: string, attrs: Attrs | undefined, extra: Extra | undefined, shown?: string): string {
  const label = shown ?? (typeof attrs?.label === "string" ? escapeHtmlText(attrs.label) : "");
  return `<span data-atom="${escapeHtmlAttr(type)}"${dataAttrs(attrs)}${dataExtra(extra)}>${label}</span>`;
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
