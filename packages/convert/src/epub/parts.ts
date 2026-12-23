// The fixed parts of an EPUB 3 package: container, package document, navigation document and style sheet.
import { calloutColors } from "../callouts.ts";
import { el, escapeText } from "../xml.ts";

/** Where the package document sits; every other path below is next to it. */
export const packagePath = "EPUB/package.opf";
export const packageFolder = "EPUB/";
export const navName = "nav.xhtml";
export const styleName = "style.css";
export const epubMime = "application/epub+zip";

const xmlHead = '<?xml version="1.0" encoding="UTF-8"?>\n';

const voidElements = new Set(["br", "col", "hr", "img", "link"]);

/** Writes one XHTML element, with a closing tag even when it is empty: some readers read the pages as HTML, where `<p/>` never ends. */
export function element(name: string, attrs?: Readonly<Record<string, string | number | undefined>>, children = ""): string {
  const xml = el(name, attrs, children);
  return children === "" && !voidElements.has(name) ? `${xml.slice(0, -2)}></${name}>` : xml;
}

export interface BookDetails {
  readonly title: string;
  /** A BCP 47 tag. */
  readonly language: string;
  readonly author: string | undefined;
  readonly identifier: string;
  /** `CCYY-MM-DDThh:mm:ssZ`, the only form the format takes. */
  readonly modified: string;
}

/** A file of the book as the manifest lists it. */
export interface ManifestItem {
  readonly id: string;
  readonly href: string;
  readonly mediaType: string;
  /** Whether a page holds MathML, which the manifest must say. */
  readonly hasMath?: boolean;
}

/** A heading in the table of contents, with the headings under it. */
export interface NavEntry {
  readonly label: string;
  readonly href: string;
  readonly children: NavEntry[];
}

export function containerXml(): string {
  return (
    xmlHead +
    el(
      "container",
      { version: "1.0", xmlns: "urn:oasis:names:tc:opendocument:xmlns:container" },
      el("rootfiles", undefined, el("rootfile", { "full-path": packagePath, "media-type": "application/oebps-package+xml" })),
    )
  );
}

/** The package document. Chapters are read in the order given; every other item is only listed. */
export function packageXml(book: BookDetails, chapters: readonly ManifestItem[], resources: readonly ManifestItem[]): string {
  const item = ({ id, href, mediaType, hasMath }: ManifestItem, properties = hasMath ? "mathml" : undefined) => el("item", { id, href, "media-type": mediaType, properties });
  const metadata =
    el("dc:identifier", { id: "book-id" }, escapeText(book.identifier)) +
    el("dc:title", undefined, escapeText(book.title)) +
    el("dc:language", undefined, escapeText(book.language)) +
    (book.author ? el("dc:creator", undefined, escapeText(book.author)) : "") +
    el("meta", { property: "dcterms:modified" }, book.modified);
  const manifest =
    item({ id: "nav", href: navName, mediaType: "application/xhtml+xml" }, "nav") +
    item({ id: "style", href: styleName, mediaType: "text/css" }) +
    chapters.map((chapter) => item(chapter)).join("") +
    resources.map((resource) => item(resource)).join("");
  return (
    xmlHead +
    el(
      "package",
      { xmlns: "http://www.idpf.org/2007/opf", version: "3.0", "unique-identifier": "book-id", "xml:lang": book.language },
      el("metadata", { "xmlns:dc": "http://purl.org/dc/elements/1.1/" }, metadata) +
        el("manifest", undefined, manifest) +
        el("spine", undefined, chapters.map((chapter) => el("itemref", { idref: chapter.id })).join("")),
    )
  );
}

/** An XHTML page of the book. `body` is serialized XHTML. */
export function pageXml(title: string, language: string, body: string): string {
  return (
    `${xmlHead}<!DOCTYPE html>\n` +
    element(
      "html",
      { xmlns: "http://www.w3.org/1999/xhtml", "xmlns:epub": "http://www.idpf.org/2007/ops", lang: language, "xml:lang": language },
      element("head", undefined, element("title", undefined, escapeText(title)) + element("link", { rel: "stylesheet", type: "text/css", href: styleName })) + element("body", undefined, body),
    )
  );
}

export function navXml(book: BookDetails, entries: readonly NavEntry[]): string {
  const list = (items: readonly NavEntry[]): string =>
    element("ol", undefined, items.map(({ label, href, children }) => element("li", undefined, element("a", { href }, escapeText(label)) + (children.length > 0 ? list(children) : ""))).join(""));
  return pageXml(book.title, book.language, element("nav", { "epub:type": "toc", role: "doc-toc", "aria-label": book.title }, element("h1", undefined, escapeText(book.title)) + list(entries)));
}

/** Kept short: readers bring their own fonts, sizes and colors, and people change them. */
export const styleSheet = `p, h1, h2, h3, h4, h5, h6, caption, figcaption { white-space: pre-wrap; }
blockquote { margin: 1em 0; padding-left: 1em; border-left: 3px solid #bfbfbf; }
.callout { margin: 1em 0; padding-left: 1em; border-left: 3px solid; }
${Object.entries(calloutColors).map(([tone, color]) => `.callout.${tone} { border-left-color: #${color.toLowerCase()}; }`).join("\n")}
pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: 0.5em; border: 1px solid #bfbfbf; }
code { font-family: monospace; }
li > p { margin: 0.25em 0; }
ul.tasks { list-style: none; padding-left: 1em; }
img { max-width: 100%; height: auto; }
figure { margin: 1em 0; }
figcaption { margin-top: 0.25em; font-size: 0.9em; }
table { border-collapse: collapse; margin: 1em 0; }
th, td { border: 1px solid #bfbfbf; padding: 0.25em 0.5em; vertical-align: top; }
th { text-align: left; }
th > p, td > p { margin: 0; }
mark { color: #000; background-color: #ffeb3b; }
`;
