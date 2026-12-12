import { isSafeImageUrl, isSafeLinkUrl, isTextRun } from "@molat/engine";
import type { Block, Inline } from "@molat/engine";
import { own } from "./own.ts";

// URL checks for documents, using the engine's allowlist. Readers drop unsafe URLs, writers never
// output them, validateDoc reports them. Both readers hand these checks URLs whose character
// references are already decoded: mdast decodes them in link destinations, htmlparser2 in attributes.

/**
 * Attr names that hold a URL, and the check for each. The schema has no way to declare an attr as a
 * URL, so any block, mark or atom attr with one of these names is checked.
 */
export const urlAttrs: Readonly<Record<string, (url: string) => boolean>> = { href: isSafeLinkUrl, url: isSafeLinkUrl, src: isSafeImageUrl };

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
