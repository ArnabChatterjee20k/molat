// Reads the static site's HTML for the site test: tags, attributes, ids and element text, in one linear pass.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface Tag {
  readonly name: string;
  readonly attrs: ReadonlyMap<string, string>;
  /** Index in the page just after the tag's closing ">". */
  readonly end: number;
}

export interface Page {
  readonly html: string;
  readonly tags: readonly Tag[];
  readonly ids: ReadonlySet<string>;
}

const entities: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

/** Decodes the character references the site uses. */
export function decodeText(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_match, name: string) => entities[name]!);
}

/** Elements whose content is text, not markup: the scan skips to their closing tag. */
const rawTextElements = new Set(["script", "style"]);

/** Splits a page into tags. Comments and script and style content are skipped; text between tags is not kept. */
export function readPage(html: string): Page {
  const tags: Tag[] = [];
  const ids = new Set<string>();
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) break;
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      if (close < 0) break;
      at = close + 3;
      continue;
    }
    const nameMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(open, open + 64));
    if (!nameMatch) {
      at = open + 1;
      continue;
    }
    const name = nameMatch[1]!.toLowerCase();
    const attrs = new Map<string, string>();
    let i = open + nameMatch[0].length;
    // Attributes: name, or name=value with the value quoted or bare, up to an unquoted ">".
    while (i < html.length && html[i] !== ">") {
      const attr = /^\s*([^\s=>/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/.exec(html.slice(i, i + 4096));
      if (!attr || attr[0].length === 0) {
        i++;
        continue;
      }
      attrs.set(attr[1]!.toLowerCase(), decodeText(attr[2] ?? attr[3] ?? attr[4] ?? ""));
      i += attr[0].length;
    }
    const end = Math.min(i + 1, html.length);
    tags.push({ name, attrs, end });
    const id = attrs.get("id");
    if (id !== undefined) ids.add(id);
    at = end;
    if (rawTextElements.has(name)) {
      const close = html.indexOf(`</${name}`, at);
      at = close < 0 ? html.length : close;
    }
  }
  return { html, tags, ids };
}

/** The text inside the element with this id, up to its closing tag, with markup removed and references decoded. */
export function textOf(page: Page, id: string): string | undefined {
  const tag = page.tags.find((candidate) => candidate.attrs.get("id") === id);
  if (!tag) return undefined;
  const close = page.html.indexOf(`</${tag.name}>`, tag.end);
  if (close < 0) return undefined;
  return decodeText(page.html.slice(tag.end, close).replace(/<[^>]*>/g, ""));
}

/** Every file under `dir`, as paths relative to it with "/" separators. */
export function filesUnder(dir: string, prefix = ""): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...filesUnder(path, `${prefix}${entry}/`));
    else found.push(`${prefix}${entry}`);
  }
  return found;
}

export function readSitePage(siteDir: string, path: string): Page {
  return readPage(readFileSync(join(siteDir, path), "utf8"));
}
