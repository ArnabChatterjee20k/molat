import { capLength, cleanText, cleanUrl, decodeEntities, htmlTokens, textOfHtml } from "../text.ts";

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

/** How much of a page is read for its head. Heads are a few KB; this bounds the work on any page. */
const HEAD_LIMIT = 256_000;

/** The attributes of one start tag, e.g. '<meta name="a" content="b">'. First value wins; values are decoded. */
export function attributesOf(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  let at = tag.search(/[\s/>]/);
  if (at < 0) return attributes;
  const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char);
  while (at < tag.length) {
    while (at < tag.length && (isSpace(tag[at]) || tag[at] === "/")) at++;
    if (at >= tag.length || tag[at] === ">") break;
    const nameStart = at;
    while (at < tag.length && !isSpace(tag[at]) && tag[at] !== "=" && tag[at] !== ">" && tag[at] !== "/") at++;
    const name = tag.slice(nameStart, at).toLowerCase();
    while (isSpace(tag[at])) at++;
    let value = "";
    if (tag[at] === "=") {
      at++;
      while (isSpace(tag[at])) at++;
      const quote = tag[at];
      if (quote === "\"" || quote === "'") {
        const close = tag.indexOf(quote, at + 1);
        const end = close < 0 ? tag.length : close;
        value = tag.slice(at + 1, end);
        at = end + 1;
      } else {
        const valueStart = at;
        while (at < tag.length && !isSpace(tag[at]) && tag[at] !== ">") at++;
        value = tag.slice(valueStart, at);
      }
    }
    if (name !== "" && !attributes.has(name)) attributes.set(name, decodeEntities(value));
  }
  return attributes;
}

/** Reads the head of an HTML page (its first 256 KB at most). Values are cleaned; URLs resolve against `base`. */
export function readPageMeta(html: string, base: URL): PageMeta {
  const head = capLength(html, HEAD_LIMIT);
  const meta = new Map<string, string>();
  let oembed: string | undefined;
  let titleTag: string | undefined;
  for (const token of htmlTokens(head)) {
    if (token.kind === "text") {
      if (token.rawTextOf === "title" && titleTag === undefined) titleTag = token.text;
      continue;
    }
    if ((token.name === "head" && token.isEnd) || (token.name === "body" && !token.isEnd)) break;
    if (token.isEnd || (token.name !== "meta" && token.name !== "link")) continue;
    const attributes = attributesOf(head.slice(token.start, token.end));
    if (token.name === "meta") {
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

/** Post text (the first paragraph) and date (the last link, when it holds a year) from oEmbed blockquote markup. */
export function readPostMarkup(html: string): { description?: string; published?: string } {
  const markup = capLength(html, 20_000);
  let paragraph: string | undefined;
  let paragraphStart = -1;
  let linkStart = -1;
  let lastLink: string | undefined;
  for (const token of htmlTokens(markup)) {
    if (token.kind !== "tag") continue;
    if (token.name === "p" && !token.isEnd && paragraph === undefined && paragraphStart < 0) paragraphStart = token.end;
    else if (token.name === "p" && token.isEnd && paragraphStart >= 0 && paragraph === undefined) paragraph = markup.slice(paragraphStart, token.start);
    else if (token.name === "a" && !token.isEnd) linkStart = token.end;
    else if (token.name === "a" && token.isEnd && linkStart >= 0) {
      lastLink = markup.slice(linkStart, token.start);
      linkStart = -1;
    }
  }
  const description = paragraph === undefined ? undefined : textOfHtml(paragraph, 600);
  const date = lastLink === undefined ? undefined : textOfHtml(lastLink, 60);
  return {
    ...(description === undefined ? {} : { description }),
    ...(date !== undefined && /\d{4}/.test(date) ? { published: date } : {}),
  };
}
