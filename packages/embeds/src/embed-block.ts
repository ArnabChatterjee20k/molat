// The embed block: <molat-embed> wired into the editor through defineBlock.

import { defineBlock, fail, findBlock, findPlace, isSafeImageUrl, isSafeLinkUrl, ok } from "@molat/engine";
import type { AttrSpec, Attrs, Block, JsonValue } from "@molat/engine";
import { toBlockAttrs } from "./embed.ts";
import { linkEmbed, matchEmbed } from "./match.ts";
import { cleanNumber, cleanText, cleanUrl, isWellFormed } from "./text.ts";

const isString = (value: JsonValue): value is string => typeof value === "string";
const isPageUrl = (value: JsonValue) => isString(value) && cleanUrl(value) === value && isSafeLinkUrl(value);
const optional = (check: (value: JsonValue) => boolean) => ({ default: null, validate: (value: JsonValue) => value === null || check(value) });
const isCleanText = (max: number) => (value: JsonValue) => isString(value) && cleanText(value, max) === value;
const isSize = (value: JsonValue) => typeof value === "number" && cleanNumber(value) === value;

/** What each embed attr may hold. Attrs come from documents, peers and agents. */
const embedAttrSpecs: Readonly<Record<string, AttrSpec>> = {
  provider: { validate: (value) => isString(value) && /^[a-z0-9-]{1,40}$/.test(value) },
  id: { default: "", validate: (value) => isString(value) && value.length <= 512 && isWellFormed(value) && !/[\u0000-\u001F\u007F]/.test(value) },
  url: { validate: isPageUrl },
  kind: optional(isCleanText(300)),
  start: optional((value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e7),
  title: optional(isCleanText(300)),
  thumbnail: optional((value) => isString(value) && cleanUrl(value) === value && isSafeImageUrl(value)),
  width: optional(isSize),
  height: optional(isSize),
  aspect: optional(isSize),
};

/** The URL an embed block points at, if its attrs hold a safe one. */
function urlOf(block: Block): string | null {
  const url = block.attrs?.url;
  return typeof url === "string" && isPageUrl(url) ? url : null;
}

function fitsSpec(attrs: Attrs): boolean {
  return Object.entries(attrs).every(([name, value]) => Object.hasOwn(embedAttrSpecs, name) && embedAttrSpecs[name]!.validate!(value));
}

/** Attrs for an http(s) URL: the provider's embed when one knows it, else a link card. Null for anything else. */
export function embedAttrsFor(text: string): Attrs | null {
  const line = text.trim();
  // Only a URL written with its scheme: "notes.md" on its own line stays text.
  if (line.length > 2048 || !/^https?:\/\/\S+$/i.test(line)) return null;
  // A provider match the block can't store (an over-long id, a decoded line break) is a link card instead.
  for (const embed of [matchEmbed(line), linkEmbed(line)]) {
    const attrs = embed === null ? null : toBlockAttrs(embed);
    if (attrs !== null && fitsSpec(attrs)) return attrs;
  }
  return null;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * The embed block, for `createEditor({ blocks })`, `mountView(..., { customBlocks })` and the
 * writers. Stored as `{ type: "embed", attrs: EmbedAttrs }` and shown by `<molat-embed>` (call
 * `defineMolatEmbed()` once). In plain Markdown it is a bare URL on its own line; in DOCX, a link.
 */
export const embedBlock = defineBlock({
  type: "embed",
  spec: { kind: "atom", attrs: embedAttrSpecs },
  element: "molat-embed",
  toMarkdown: (block) => urlOf(block) ?? "",
  fromMarkdown: embedAttrsFor,
  toHTML: (block) => {
    const url = urlOf(block);
    if (url === null) return "";
    const escaped = escapeHtml(url);
    return `<p><a href="${escaped}">${escaped}</a></p>`;
  },
  toInlines: (block) => {
    const url = urlOf(block);
    return url === null ? [] : [{ text: url, marks: [{ type: "link", attrs: { href: url } }] }];
  },
  // In the slash menu: "/embed" asks for the URL, then runs insertEmbed with it.
  menu: { label: "Embed", keywords: ["video", "youtube", "tweet", "link", "url"], icon: "▶", command: "insertEmbed", input: { name: "url", label: "Paste a link" } },
  commands: {
    /** Inserts an embed for `url` after the block holding the selection (or after `after`, a block id). */
    insertEmbed: (context, args) => {
      const attrs = typeof args.url === "string" && args.url.length <= 2048 ? embedAttrsFor(args.url) : null;
      if (attrs === null) return fail("invalid_arguments", "insertEmbed: url must be an http or https URL.", 'Pass { url: "https://..." }.');
      const selection = context.selection;
      const anchor = typeof args.after === "string" ? args.after : selection.kind === "text" ? selection.head.blockId : selection.blockIds[selection.blockIds.length - 1];
      if (anchor === undefined || !findBlock(context.doc, anchor)) return fail("block_not_found", `insertEmbed: no block "${String(anchor)}".`, "Pass after: the id of an existing block.");
      // Right after the anchor, in the same parent; the engine refuses parents that don't take embeds.
      const place = findPlace(context.doc, anchor)!;
      const id = context.createBlockId();
      return ok({
        ops: [{ type: "insert_block", parentId: place.parentId, index: place.index + 1, block: { id, type: "embed", attrs } }],
        selectionAfter: { kind: "blocks", blockIds: [id] },
      });
    },
  },
});
