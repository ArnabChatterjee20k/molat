// The fixed parts of every .docx we write: package relationships, styles, settings and the numbering definitions.
import { el, xmlDeclaration } from "../xml.ts";

export const ns = {
  w: "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  wp: "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
  a: "http://schemas.openxmlformats.org/drawingml/2006/main",
  pic: "http://schemas.openxmlformats.org/drawingml/2006/picture",
  w14: "http://schemas.microsoft.com/office/word/2010/wordml",
  w15: "http://schemas.microsoft.com/office/word/2012/wordml",
  mc: "http://schemas.openxmlformats.org/markup-compatibility/2006",
  rel: "http://schemas.openxmlformats.org/package/2006/relationships",
  ct: "http://schemas.openxmlformats.org/package/2006/content-types",
} as const;

export const relTypes = {
  officeDocument: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
  styles: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles",
  numbering: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering",
  settings: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings",
  hyperlink: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
  image: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
} as const;

/** Twips of left indent per list level and per blockquote level. */
export const indentStep = 720;
/** Hanging indent of a list item: room for its bullet or number. */
export const listHanging = 360;

/** Style ids we write. Import also recognises common ids from Word, Google Docs and LibreOffice. */
export const styleIds = {
  normal: "Normal",
  heading: (level: number) => `Heading${level}`,
  quote: "Quote",
  code: "Code",
  listParagraph: "ListParagraph",
  inlineCode: "InlineCode",
  hyperlink: "Hyperlink",
  caption: "Caption",
} as const;

export interface Relationship {
  readonly id: string;
  readonly type: string;
  readonly target: string;
  readonly isExternal?: boolean;
}

export function relationshipsXml(relationships: readonly Relationship[]): string {
  const items = relationships
    .map((rel) => el("Relationship", { Id: rel.id, Type: rel.type, Target: rel.target, TargetMode: rel.isExternal ? "External" : undefined }))
    .join("");
  return xmlDeclaration + el("Relationships", { xmlns: ns.rel }, items);
}

/** `extraOverrides`: [part name, content type] of optional parts, such as comments. */
export function contentTypesXml(mediaExtensions: ReadonlyMap<string, string>, extraOverrides: readonly (readonly [string, string])[] = []): string {
  const defaults = [
    el("Default", { Extension: "rels", ContentType: "application/vnd.openxmlformats-package.relationships+xml" }),
    el("Default", { Extension: "xml", ContentType: "application/xml" }),
    ...[...mediaExtensions].map(([extension, mime]) => el("Default", { Extension: extension, ContentType: mime })),
  ];
  const wml = "application/vnd.openxmlformats-officedocument.wordprocessingml";
  const overrides = [
    el("Override", { PartName: "/word/document.xml", ContentType: `${wml}.document.main+xml` }),
    el("Override", { PartName: "/word/styles.xml", ContentType: `${wml}.styles+xml` }),
    el("Override", { PartName: "/word/numbering.xml", ContentType: `${wml}.numbering+xml` }),
    el("Override", { PartName: "/word/settings.xml", ContentType: `${wml}.settings+xml` }),
    ...extraOverrides.map(([partName, contentType]) => el("Override", { PartName: partName, ContentType: contentType })),
  ];
  return xmlDeclaration + el("Types", { xmlns: ns.ct }, defaults.join("") + overrides.join(""));
}

export function settingsXml(): string {
  const compat = el(
    "w:compat",
    undefined,
    el("w:compatSetting", { "w:name": "compatibilityMode", "w:uri": "http://schemas.microsoft.com/office/word", "w:val": 15 }),
  );
  return xmlDeclaration + el("w:settings", { "xmlns:w": ns.w }, el("w:defaultTabStop", { "w:val": indentStep }) + compat);
}

const headingSizes = [40, 32, 28, 24, 22, 22]; // half-points

export function stylesXml(): string {
  const font = el("w:rFonts", { "w:ascii": "Calibri", "w:hAnsi": "Calibri", "w:eastAsia": "Calibri", "w:cs": "Calibri" });
  const monoFont = el("w:rFonts", { "w:ascii": "Consolas", "w:hAnsi": "Consolas", "w:eastAsia": "Consolas", "w:cs": "Consolas" });
  const docDefaults = el(
    "w:docDefaults",
    undefined,
    el("w:rPrDefault", undefined, el("w:rPr", undefined, font + el("w:sz", { "w:val": 22 }) + el("w:szCs", { "w:val": 22 }))) +
      el("w:pPrDefault", undefined, el("w:pPr", undefined, el("w:spacing", { "w:after": 160, "w:line": 264, "w:lineRule": "auto" }))),
  );
  const paragraphStyle = (id: string, name: string, body: string, extra: Record<string, string | undefined> = {}) =>
    el("w:style", { "w:type": "paragraph", "w:styleId": id, ...extra }, el("w:name", { "w:val": name }) + body);
  const styles = [
    paragraphStyle(styleIds.normal, "Normal", el("w:qFormat"), { "w:default": "1" }),
    ...headingSizes.map((size, index) =>
      paragraphStyle(
        styleIds.heading(index + 1),
        `heading ${index + 1}`,
        el("w:basedOn", { "w:val": styleIds.normal }) +
          el("w:next", { "w:val": styleIds.normal }) +
          el("w:qFormat") +
          el(
            "w:pPr",
            undefined,
            el("w:keepNext") + el("w:spacing", { "w:before": 240, "w:after": 80 }) + el("w:outlineLvl", { "w:val": index }),
          ) +
          el("w:rPr", undefined, el("w:b") + el("w:sz", { "w:val": size }) + el("w:szCs", { "w:val": size })),
      ),
    ),
    paragraphStyle(
      styleIds.quote,
      "Quote",
      el("w:basedOn", { "w:val": styleIds.normal }) +
        el("w:qFormat") +
        el("w:rPr", undefined, el("w:color", { "w:val": "595959" })),
    ),
    paragraphStyle(
      styleIds.code,
      "Code",
      el("w:basedOn", { "w:val": styleIds.normal }) +
        el("w:qFormat") +
        el(
          "w:pPr",
          undefined,
          el("w:shd", { "w:val": "clear", "w:color": "auto", "w:fill": "F4F4F4" }) + el("w:spacing", { "w:after": 160, "w:line": 240, "w:lineRule": "auto" }),
        ) +
        el("w:rPr", undefined, monoFont + el("w:sz", { "w:val": 20 }) + el("w:szCs", { "w:val": 20 })),
    ),
    paragraphStyle(
      styleIds.listParagraph,
      "List Paragraph",
      el("w:basedOn", { "w:val": styleIds.normal }) +
        el("w:qFormat") +
        el("w:pPr", undefined, el("w:spacing", { "w:after": 60 }) + el("w:ind", { "w:left": indentStep })),
    ),
    paragraphStyle(
      styleIds.caption,
      "caption",
      el("w:basedOn", { "w:val": styleIds.normal }) +
        el("w:next", { "w:val": styleIds.normal }) +
        el("w:qFormat") +
        el("w:pPr", undefined, el("w:keepNext") + el("w:spacing", { "w:after": 120 })) +
        el("w:rPr", undefined, el("w:i") + el("w:sz", { "w:val": 20 }) + el("w:szCs", { "w:val": 20 })),
    ),
    el(
      "w:style",
      { "w:type": "character", "w:default": "1", "w:styleId": "DefaultParagraphFont" },
      el("w:name", { "w:val": "Default Paragraph Font" }) + el("w:uiPriority", { "w:val": 1 }) + el("w:semiHidden") + el("w:unhideWhenUsed"),
    ),
    el(
      "w:style",
      { "w:type": "character", "w:styleId": styleIds.inlineCode },
      el("w:name", { "w:val": "Inline Code" }) +
        el("w:basedOn", { "w:val": "DefaultParagraphFont" }) +
        el("w:rPr", undefined, monoFont + el("w:shd", { "w:val": "clear", "w:color": "auto", "w:fill": "F4F4F4" })),
    ),
    el(
      "w:style",
      { "w:type": "character", "w:styleId": styleIds.hyperlink },
      el("w:name", { "w:val": "Hyperlink" }) +
        el("w:basedOn", { "w:val": "DefaultParagraphFont" }) +
        el("w:rPr", undefined, el("w:color", { "w:val": "0563C1" }) + el("w:u", { "w:val": "single" })),
    ),
  ];
  return xmlDeclaration + el("w:styles", { "xmlns:w": ns.w }, docDefaults + styles.join(""));
}

/** What a list's numbers or bullets look like. Each kind is one abstract numbering definition. */
export type ListKind = "bullet" | "ordered" | "task";

export const abstractNumIds: Readonly<Record<ListKind, number>> = { bullet: 0, ordered: 1, task: 2 };

const bulletGlyphs = ["•", "◦", "▪"];
const orderedFormats = ["decimal", "lowerLetter", "lowerRoman"];
export const listLevels = 9;

function levelXml(kind: ListKind, level: number): string {
  const format = kind === "ordered" ? orderedFormats[level % 3]! : kind === "task" ? "none" : "bullet";
  const text = kind === "ordered" ? `%${level + 1}.` : kind === "task" ? "" : bulletGlyphs[level % 3]!;
  return el(
    "w:lvl",
    { "w:ilvl": level },
    el("w:start", { "w:val": 1 }) +
      el("w:numFmt", { "w:val": format }) +
      el("w:lvlText", { "w:val": text }) +
      el("w:lvlJc", { "w:val": "left" }) +
      el("w:pPr", undefined, el("w:ind", { "w:left": indentStep * (level + 1), "w:hanging": listHanging })),
  );
}

/** One numbering instance per list in the document, so each list counts from 1 on its own. */
export interface ListInstance {
  readonly numId: number;
  readonly kind: ListKind;
}

export function numberingXml(lists: readonly ListInstance[]): string {
  const abstracts = (Object.keys(abstractNumIds) as ListKind[]).map((kind) => {
    let levels = "";
    for (let level = 0; level < listLevels; level++) levels += levelXml(kind, level);
    return el(
      "w:abstractNum",
      { "w:abstractNumId": abstractNumIds[kind] },
      el("w:multiLevelType", { "w:val": "hybridMultilevel" }) + levels,
    );
  });
  const nums = lists.map((list) => {
    let overrides = "";
    for (let level = 0; level < listLevels; level++) {
      overrides += el("w:lvlOverride", { "w:ilvl": level }, el("w:startOverride", { "w:val": 1 }));
    }
    return el("w:num", { "w:numId": list.numId }, el("w:abstractNumId", { "w:val": abstractNumIds[list.kind] }) + overrides);
  });
  return xmlDeclaration + el("w:numbering", { "xmlns:w": ns.w }, abstracts.join("") + nums.join(""));
}
