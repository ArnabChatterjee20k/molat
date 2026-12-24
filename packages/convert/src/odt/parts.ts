// The fixed parts of an .odt package: manifest and styles.xml, and the names they define.
import { el, escapeText, xmlDeclaration } from "../xml.ts";
import { listStyleNames, odtMime, type ListKind } from "./conventions.ts";

export const ns = {
  "xmlns:office": "urn:oasis:names:tc:opendocument:xmlns:office:1.0",
  "xmlns:style": "urn:oasis:names:tc:opendocument:xmlns:style:1.0",
  "xmlns:text": "urn:oasis:names:tc:opendocument:xmlns:text:1.0",
  "xmlns:table": "urn:oasis:names:tc:opendocument:xmlns:table:1.0",
  "xmlns:draw": "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0",
  "xmlns:fo": "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0",
  "xmlns:svg": "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0",
  "xmlns:xlink": "http://www.w3.org/1999/xlink",
  "office:version": "1.2",
} as const;

/** A style's name as files refer to it: ODF writes characters an XML name can't hold as `_hex_`. */
export function encodedStyleName(name: string): string {
  return name.replace(/[^A-Za-z0-9.-]/gu, (char, at: number) => (char === "-" && at > 0 ? char : `_${char.codePointAt(0)!.toString(16)}_`));
}

/** Paragraph and character styles, by their name in the style list. */
export const styleNames = {
  body: "Text body",
  heading: (level: number) => `Heading ${level}`,
  quote: "Quotations",
  code: "Preformatted Text",
  listItem: "List Contents",
  rule: "Horizontal Line",
  tableCell: "Table Contents",
  tableHeading: "Table Heading",
  tableCaption: "Table",
  inlineCode: "Source Text",
  link: "Internet link",
} as const;

export function manifestXml(images: ReadonlyMap<string, { readonly mime: string }>, equationFolders: Iterable<string>): string {
  const entry = (path: string, mime: string, version?: string) => el("manifest:file-entry", { "manifest:full-path": path, "manifest:version": version, "manifest:media-type": mime });
  const entries = [entry("/", odtMime, "1.2"), entry("content.xml", "text/xml"), entry("styles.xml", "text/xml"), ...[...images].map(([path, { mime }]) => entry(path, mime)), ...[...equationFolders].flatMap((folder) => [entry(`${folder}/`, "application/vnd.oasis.opendocument.formula", "1.2"), entry(`${folder}/content.xml`, "text/xml")])];
  return xmlDeclaration + el("manifest:manifest", { "xmlns:manifest": "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0", "manifest:version": "1.2" }, entries.join(""));
}

const headingPoints = [20, 16, 14, 12, 11, 11];
const bodyFont = "Calibri";
const codeFont = "Consolas";

/** Weight and slant are given three times: for Western, East Asian and right-to-left text. */
export const boldProps = { "fo:font-weight": "bold", "style:font-weight-asian": "bold", "style:font-weight-complex": "bold" } as const;
export const italicProps = { "fo:font-style": "italic", "style:font-style-asian": "italic", "style:font-style-complex": "italic" } as const;
const fontSize = (points: number) => ({ "fo:font-size": `${points}pt`, "style:font-size-asian": `${points}pt`, "style:font-size-complex": `${points}pt` });

/** One style of the document's style list. */
export function namedStyle(family: "paragraph" | "text", name: string, attrs: Readonly<Record<string, string | number | undefined>>, props: { readonly paragraph?: string; readonly text?: string }): string {
  const encoded = encodedStyleName(name);
  return el("style:style", { "style:name": encoded, "style:display-name": encoded === name ? undefined : name, "style:family": family, ...attrs }, (props.paragraph ?? "") + (props.text ?? ""));
}

const parent = (name: string) => ({ "style:parent-style-name": encodedStyleName(name) });
const next = (name: string) => ({ "style:next-style-name": encodedStyleName(name) });
const paragraphProps = (attrs: Readonly<Record<string, string>>) => el("style:paragraph-properties", attrs);
const textProps = (attrs: Readonly<Record<string, string>>) => el("style:text-properties", attrs);

/** styles.xml: the style list, list styles and page. `codeBlockStyles` are the names of the code block styles in use. */
export function stylesXml(codeBlockStyles: readonly string[]): string {
  const fonts = el(
    "office:font-face-decls",
    undefined,
    el("style:font-face", { "style:name": bodyFont, "svg:font-family": bodyFont, "style:font-family-generic": "swiss", "style:font-pitch": "variable" }) +
      el("style:font-face", { "style:name": codeFont, "svg:font-family": codeFont, "style:font-family-generic": "modern", "style:font-pitch": "fixed" }),
  );
  const spacing = (top: string, bottom: string) => ({ "fo:margin-top": top, "fo:margin-bottom": bottom });
  const rule = "0.75pt solid #808080";
  const styles = [
    el(
      "style:default-style",
      { "style:family": "paragraph" },
      el("style:paragraph-properties", { "style:tab-stop-distance": "0.5in" }) + el("style:text-properties", { "style:font-name": bodyFont, ...fontSize(11) }),
    ),
    namedStyle("paragraph", "Standard", { "style:class": "text" }, {}),
    namedStyle("paragraph", styleNames.body, { ...parent("Standard"), "style:class": "text" }, { paragraph: paragraphProps({ ...spacing("0in", "0.11in"), "fo:line-height": "110%" }) }),
    namedStyle("paragraph", "Heading", { ...parent("Standard"), ...next(styleNames.body), "style:class": "text" }, { paragraph: paragraphProps({ ...spacing("0.17in", "0.06in"), "fo:keep-with-next": "always" }), text: textProps(boldProps) }),
    ...headingPoints.map((points, index) =>
      namedStyle("paragraph", styleNames.heading(index + 1), { ...parent("Heading"), ...next(styleNames.body), "style:default-outline-level": index + 1, "style:class": "text" }, { text: textProps(fontSize(points)) }),
    ),
    namedStyle("paragraph", styleNames.quote, { ...parent(styleNames.body), "style:class": "html" }, { paragraph: paragraphProps({ "fo:padding-left": "0.1in", "fo:border-left": "2.25pt solid #bfbfbf" }), text: textProps({ "fo:color": "#595959" }) }),
    namedStyle(
      "paragraph",
      styleNames.code,
      { ...parent("Standard"), "style:class": "html" },
      { paragraph: paragraphProps({ ...spacing("0in", "0.11in"), "fo:background-color": "#f4f4f4" }), text: textProps({ "style:font-name": codeFont, "style:font-name-asian": codeFont, "style:font-name-complex": codeFont, ...fontSize(10) }) },
    ),
    ...codeBlockStyles.map((name) => namedStyle("paragraph", name, parent(styleNames.code), {})),
    namedStyle("paragraph", styleNames.listItem, { ...parent("Standard"), "style:class": "html" }, { paragraph: paragraphProps(spacing("0in", "0.04in")) }),
    namedStyle("paragraph", styleNames.rule, { ...parent("Standard"), ...next(styleNames.body), "style:class": "html" }, { paragraph: paragraphProps({ ...spacing("0in", "0.17in"), "fo:border-bottom": rule, "fo:padding": "0in" }) }),
    namedStyle("paragraph", styleNames.tableCell, { ...parent("Standard"), "style:class": "extra" }, {}),
    namedStyle("paragraph", styleNames.tableHeading, { ...parent(styleNames.tableCell), "style:class": "extra" }, { text: textProps(boldProps) }),
    namedStyle("paragraph", "Caption", { ...parent("Standard"), "style:class": "extra" }, { paragraph: paragraphProps({ ...spacing("0.04in", "0.08in"), "fo:keep-with-next": "always" }), text: textProps({ ...italicProps, ...fontSize(10) }) }),
    namedStyle("paragraph", styleNames.tableCaption, { ...parent("Caption"), "style:class": "extra" }, {}),
    namedStyle("text", styleNames.inlineCode, {}, { text: textProps({ "style:font-name": codeFont, "style:font-name-asian": codeFont, "style:font-name-complex": codeFont, "fo:background-color": "#f4f4f4" }) }),
    namedStyle("text", styleNames.link, {}, { text: textProps({ "fo:color": "#0563c1", "style:text-underline-style": "solid", "style:text-underline-width": "auto", "style:text-underline-color": "font-color" }) }),
    ...(Object.keys(listStyleNames) as ListKind[]).map(listStyleXml),
  ];
  const page = el(
    "style:page-layout",
    { "style:name": "Page" },
    el("style:page-layout-properties", { "fo:page-width": "8.5in", "fo:page-height": "11in", "style:print-orientation": "portrait", "fo:margin-top": "1in", "fo:margin-bottom": "1in", "fo:margin-left": "1in", "fo:margin-right": "1in" }),
  );
  return (
    xmlDeclaration +
    el(
      "office:document-styles",
      ns,
      fonts +
        el("office:styles", undefined, styles.join("")) +
        el("office:automatic-styles", undefined, page) +
        el("office:master-styles", undefined, el("style:master-page", { "style:name": "Standard", "style:page-layout-name": "Page" })),
    )
  );
}

const bulletGlyphs = ["•", "◦", "▪"];
const numberFormats = ["1", "a", "i"];
/** Levels a list style describes; deeper lists look like the last one. */
const listLevels = 10;

function listStyleXml(kind: ListKind): string {
  let levels = "";
  for (let level = 0; level < listLevels; level++) {
    const position = el(
      "style:list-level-properties",
      { "text:list-level-position-and-space-mode": "label-alignment" },
      el("style:list-level-label-alignment", { "text:label-followed-by": kind === "task" ? "nothing" : "listtab", "fo:text-indent": "-0.25in", "fo:margin-left": `${(level + 1) / 2}in` }),
    );
    if (kind === "bullet") levels += el("text:list-level-style-bullet", { "text:level": level + 1, "text:bullet-char": bulletGlyphs[level % 3] }, position);
    // A number style without a format shows no label: the task's own checkbox glyph stands there.
    else levels += el("text:list-level-style-number", { "text:level": level + 1, "style:num-format": kind === "task" ? "" : numberFormats[level % 3], "style:num-suffix": kind === "task" ? undefined : "." }, position);
  }
  const name = listStyleNames[kind];
  return el("text:list-style", { "style:name": encodedStyleName(name), "style:display-name": name }, levels);
}

/** content.xml around the document's automatic styles and body, both serialized XML. */
export function contentXml(automaticStyles: string, body: string): string {
  return xmlDeclaration + el("office:document-content", ns, el("office:automatic-styles", undefined, automaticStyles) + el("office:body", undefined, el("office:text", undefined, body)));
}

export const imageDescription = (alt: string): string => (alt ? el("svg:desc", undefined, escapeText(alt)) : "");
