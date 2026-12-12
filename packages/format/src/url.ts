import { isTextRun } from "@molat/engine";
import type { Block, Inline } from "@molat/engine";

// The one check for URLs in documents. Readers drop what fails it, writers never output it, and
// validateDoc reports it. Exported so packages/view renders with the same rule.

/** What a URL is for: a link target, or an image source (which may also be a `data:image/…` URL). */
export type UrlKind = "link" | "image";

const allowedSchemes = new Set(["http", "https", "mailto", "tel"]);

/**
 * Whether a URL is safe to put in a document: http, https, mailto, tel, or relative (no scheme);
 * images may also be `data:image/…`. Everything else (javascript:, vbscript:, file:, data: links…) is not.
 */
export function isSafeUrl(url: string, kind: UrlKind = "link"): boolean {
  // Browsers ignore control characters and whitespace inside a scheme, so the check does too.
  const compact = url.replace(/[\u0000- \u007f]/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1]?.toLowerCase();
  if (scheme === undefined) return true;
  if (allowedSchemes.has(scheme)) return true;
  return kind === "image" && scheme === "data" && /^data:image\/[a-z0-9.+-]+[;,]/i.test(compact);
}

/** Attr names that hold a URL, and what kind. Any block, mark or atom attr with one of these names is checked. */
export const urlAttrs: Readonly<Record<string, UrlKind>> = { href: "link", url: "link", src: "image" };

/** Whether attrs hold a URL (by `urlAttrs`) that `isSafeUrl` rejects. */
export function hasUnsafeUrl(attrs: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!attrs) return false;
  return Object.entries(urlAttrs).some(([name, kind]) => {
    const value = attrs[name];
    return typeof value === "string" && !isSafeUrl(value, kind);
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
