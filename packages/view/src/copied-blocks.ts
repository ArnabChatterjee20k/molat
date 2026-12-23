// The clipboard's own form for Molat blocks: copied from one editor, they are pasted in another one as they were,
// also what HTML can't say (a custom block's attrs, blocks of a type this editor doesn't know).
import { defaultSchemaSpec, isMediaType, isSafeHref, isSafeMediaSrc, isSafeSrc, MAX_INSERT_BLOCKS, MAX_INSERT_DEPTH } from "@molat/engine";
import type { Attrs, Block, Inline, SchemaSpec } from "@molat/engine";

export const BLOCKS_TYPE = "application/x-molat-blocks+json";

/** Longest text written and read, as for pasted HTML. A longer copy is pasted from its HTML or text. */
const MAX_LENGTH = 10_000_000;

/** The blocks as text for the clipboard, with the address of the page they are from. Null when that is too long. */
export function writeBlocks(blocks: readonly Block[], page: string): string | null {
  const written = JSON.stringify({ version: 1, page, blocks });
  return written.length > MAX_LENGTH ? null : written;
}

/**
 * The blocks on a clipboard, which any page can have written: links, images, videos, sounds and files with an unsafe
 * address are left out, and from a page elsewhere, relative addresses are made absolute. The engine checks the rest
 * when they are inserted.
 * Null when it can't be read, holds too much, or holds a standard block, mark or atom that `schema` leaves out: such an
 * editor is meant to be without, so it gets the HTML's version of it, and no block it can't display.
 */
export function readBlocks(written: string, page: string, schema: SchemaSpec | undefined): readonly Block[] | null {
  if (written.length === 0 || written.length > MAX_LENGTH) return null;
  let read: unknown;
  try {
    read = JSON.parse(written);
  } catch {
    return null;
  }
  if (!isRecord(read) || read.version !== 1 || !Array.isArray(read.blocks) || read.blocks.length === 0) return null;
  const from = typeof read.page === "string" ? URL.parse(read.page) : null;
  const base = from && /^https?:$/.test(from.protocol) && from.origin !== URL.parse(page)?.origin ? from.href : null;
  const addressOf = (address: string): string => (base && !URL.canParse(address) ? (URL.parse(address, base)?.href ?? address) : address);
  const isLeftOut = (kind: "blocks" | "marks" | "atoms", type: unknown): boolean => schema !== undefined && typeof type === "string" && Object.hasOwn(defaultSchemaSpec[kind], type) && !Object.hasOwn(schema[kind], type);

  /** Null for a link without a safe address, or for something that isn't a mark. */
  const readMark = (mark: unknown): Record<string, unknown> | null => {
    if (!isRecord(mark)) return null;
    if (mark.type !== "link" || !isRecord(mark.attrs)) return mark;
    const { href } = mark.attrs;
    return typeof href === "string" && isSafeHref(href) ? { ...mark, attrs: { ...mark.attrs, href: addressOf(href) } } : null;
  };

  const blocks: unknown[] = [];
  const pending: { source: readonly unknown[]; target: unknown[]; depth: number }[] = [{ source: read.blocks, target: blocks, depth: 1 }];
  let count = 0;
  while (pending.length > 0) {
    const { source, target, depth } = pending.pop()!;
    count += source.length;
    if (depth > MAX_INSERT_DEPTH || count > MAX_INSERT_BLOCKS) return null;
    for (const block of source) {
      if (!isRecord(block) || isLeftOut("blocks", block.type)) return null;
      const { src } = isRecord(block.attrs) ? block.attrs : ({} as Attrs);
      const isSafe = block.type === "image" ? isSafeSrc : typeof block.type === "string" && isMediaType(block.type) ? isSafeMediaSrc : null;
      const hasAddress = isSafe !== null && typeof src === "string";
      if (hasAddress && !isSafe(src)) continue;
      const copy: Record<string, unknown> = hasAddress ? { ...block, attrs: { ...(block.attrs as Attrs), src: addressOf(src) } } : { ...block };
      if (Array.isArray(block.content)) {
        const content: unknown[] = [];
        for (const inline of block.content) {
          if (!isRecord(inline) || isLeftOut("atoms", inline.type)) return null;
          if (!Array.isArray(inline.marks)) content.push(inline);
          else if (inline.marks.some((mark) => isRecord(mark) && isLeftOut("marks", mark.type))) return null;
          else content.push({ ...inline, marks: inline.marks.map(readMark).filter((mark) => mark !== null) });
        }
        copy.content = content as Inline[];
      }
      if (Array.isArray(block.children)) {
        const children: unknown[] = [];
        copy.children = children;
        pending.push({ source: block.children, target: children, depth: depth + 1 });
      }
      target.push(copy);
    }
  }
  return blocks.length > 0 ? (blocks as Block[]) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
