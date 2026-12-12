import { isTextRun } from "@molat/engine";
import type { Block, Inline } from "@molat/engine";

// URL checks for documents. Readers drop unsafe URLs, writers never output them, validateDoc reports them.
// TODO: import isSafeLinkUrl/isSafeImageUrl from @molat/engine once PR #13 merges, and delete the
// two copies below (copied from packages/engine/src/url.ts on feat/safe-url, e69962b).

const LINK_SCHEMES = new Set(["http", "https", "mailto", "tel"]);
const IMAGE_SCHEMES = new Set(["http", "https", "blob"]);
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp|avif)(?:;[a-z0-9=._-]+)*;base64,[a-z0-9+/]*={0,2}$/i;

function compact(url: string): string {
  return url.replace(/[\u0000- \u007f]/g, "");
}

function schemeOf(url: string): string | undefined {
  return /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
}

/** Copy of the engine's isSafeLinkUrl: http, https, mailto, tel, or relative. */
export function isSafeLinkUrl(url: string): boolean {
  const scheme = schemeOf(compact(url));
  return scheme === undefined || LINK_SCHEMES.has(scheme);
}

/** Copy of the engine's isSafeImageUrl: http, https, blob, relative, or a base64 raster data URL. */
export function isSafeImageUrl(url: string): boolean {
  const compacted = compact(url);
  const scheme = schemeOf(compacted);
  if (scheme === undefined) return true;
  if (scheme === "data") return IMAGE_DATA_URL.test(compacted);
  return IMAGE_SCHEMES.has(scheme);
}

/**
 * Attr names that hold a URL, and the check for each. The schema has no way to declare an attr as a
 * URL, so any block, mark or atom attr with one of these names is checked.
 */
export const urlAttrs: Readonly<Record<string, (url: string) => boolean>> = { href: isSafeLinkUrl, url: isSafeLinkUrl, src: isSafeImageUrl };

/** Whether attrs hold a URL (by `urlAttrs`) that `isSafeUrl` rejects. */
export function hasUnsafeUrl(attrs: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!attrs) return false;
  return Object.entries(urlAttrs).some(([name, isSafe]) => {
    const value = attrs[name];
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
