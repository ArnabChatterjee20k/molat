import { cleanText, cleanUrl, decodeEntities } from "../text.ts";

/** What a page says about itself in its head: OpenGraph, Twitter Card and oEmbed discovery. */
export interface PageMeta {
  readonly title?: string;
  readonly description?: string;
  readonly siteName?: string;
  readonly image?: string;
  /** The Twitter Card type, e.g. "summary" (small square image) or "summary_large_image". */
  readonly cardType?: string;
  readonly author?: string;
  readonly published?: string;
  /** The JSON oEmbed endpoint the page links to. */
  readonly oembed?: string;
}

function attributesOf(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of tag.matchAll(/([^\s=/<>"']+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    const name = match[1]!.toLowerCase();
    if (!attributes.has(name)) attributes.set(name, decodeEntities(match[3] ?? match[4] ?? match[5] ?? ""));
  }
  return attributes;
}

/** Reads the head of an HTML page. Values are cleaned; URLs resolve against `base`. */
export function readPageMeta(html: string, base: URL): PageMeta {
  const end = html.search(/<\/head\s*>|<body[\s>]/i);
  const head = (end < 0 ? html : html.slice(0, end)).replace(/<!--[\s\S]*?-->/g, "");
  const meta = new Map<string, string>();
  let oembed: string | undefined;
  for (const tag of head.match(/<(meta|link)\b[^>]*>/gi) ?? []) {
    const attributes = attributesOf(tag);
    if (/^<meta/i.test(tag)) {
      const key = (attributes.get("property") ?? attributes.get("name") ?? "").toLowerCase();
      const content = attributes.get("content");
      if (key !== "" && content !== undefined && !meta.has(key)) meta.set(key, content);
      continue;
    }
    const rel = (attributes.get("rel") ?? "").toLowerCase().split(/\s+/);
    if (oembed === undefined && rel.includes("alternate") && (attributes.get("type") ?? "").toLowerCase() === "application/json+oembed") {
      oembed = cleanUrl(attributes.get("href"), base);
    }
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(head)?.[1];
  const first = (...keys: string[]) => keys.map((key) => meta.get(key)).find((value) => value !== undefined && value.trim() !== "");
  const result: Record<string, string> = {};
  const set = (key: keyof PageMeta, value: string | undefined) => {
    if (value !== undefined) result[key] = value;
  };
  set("title", cleanText(first("og:title", "twitter:title") ?? (titleTag === undefined ? undefined : decodeEntities(titleTag)), 300));
  set("description", cleanText(first("og:description", "twitter:description", "description"), 600));
  set("siteName", cleanText(first("og:site_name", "application-name"), 100));
  set("image", cleanUrl(first("og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"), base));
  set("cardType", cleanText(first("twitter:card"), 40));
  set("author", cleanText(first("author", "twitter:creator"), 100));
  set("published", cleanText(first("article:published_time", "og:published_time", "date"), 60));
  set("oembed", oembed);
  return result as PageMeta;
}
