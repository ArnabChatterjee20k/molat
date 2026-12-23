import { isSafeHref, isSafeSrc, isTextRun } from "@molat/engine";
import type { Block, Inline } from "@molat/engine";
import { own } from "./own.ts";

// URL checks for documents, using the engine's allowlist. Readers drop unsafe URLs, writers never
// output them, validateDoc reports them. The parsers decode most character references before a
// check (the Markdown parser in link destinations, htmlparser2 in attributes), but some stay literal: Markdown
// leaves numeric ones without a `;`, block comments and JSON leave all of them. A browser would
// still decode those, so a URL must pass the engine's isSafeHref / isSafeSrc, which check it both
// as written and with references decoded.

export { isSafeHref, isSafeSrc };

/**
 * Attr names that hold a URL, and the check for each. The schema has no way to declare an attr as a
 * URL, so any block, mark or atom attr with one of these names is checked.
 */
export const urlAttrs: Readonly<Record<string, (url: string) => boolean>> = { href: isSafeHref, url: isSafeHref, src: isSafeSrc };

const urlChecks = Object.entries(urlAttrs);

/** Whether attrs hold a URL (by `urlAttrs`) that its check rejects. */
export function hasUnsafeUrl(attrs: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!attrs) return false;
  return urlChecks.some(([name, isSafe]) => {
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
