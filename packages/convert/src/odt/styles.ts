// Reads an .odt file's styles: what a paragraph's or run's style says about its block and marks, and what labels lists have.
import { codeCharStyle, codeStyle, headingStyle, linkStyle, monospaceFont, quoteStyle, titleStyle, type RunLook } from "../reading.ts";
import { childElements, firstChild, type XmlElement } from "../xml.ts";
import { codeBlockLanguage, defaultHighlightHex } from "./conventions.ts";

type Align = "left" | "center" | "right";

interface StyleDef {
  /** The name shown in the style list. */
  readonly name: string;
  readonly parent: string | undefined;
  /** Made by the program for formatting the writer applied by hand, as opposed to a style from the style list. */
  readonly isAutomatic: boolean;
  readonly look: RunLook;
  readonly align: Align | undefined;
  readonly outlineLevel: number | undefined;
  /** A line below and none on the other sides. Undefined when the style sets no border. */
  readonly hasRule: boolean | undefined;
  readonly columnWidth: number | null;
  readonly indent: number | null;
}

export interface ParagraphLook {
  readonly role: { readonly kind: "heading"; readonly level: number } | { readonly kind: "codeBlock"; readonly language: string | null } | { readonly kind: "code" | "quote" | "caption" | "paragraph" };
  /** Formatting given to the whole paragraph by hand. */
  readonly look: RunLook;
  readonly align: Align | undefined;
  readonly hasRule: boolean;
  /** In the style of a table's header cells. */
  readonly isTableHeading: boolean;
  /** How far the paragraph was moved in from the left by hand, in CSS pixels. */
  readonly indent: number;
}

export interface ListLevel {
  readonly kind: "bullet" | "ordered" | "none";
  readonly char: string;
  readonly start: number;
}

interface ListStyle {
  readonly name: string;
  readonly levels: ReadonlyMap<number, ListLevel>;
}

export interface OdtStyles {
  readonly paragraph: (styleName: string | undefined) => ParagraphLook;
  /** A character style's formatting, with that of the styles it is based on. */
  readonly run: (styleName: string | undefined) => RunLook;
  readonly list: (styleName: string | undefined) => ListStyle | undefined;
  /** In CSS pixels. */
  readonly columnWidth: (styleName: string | undefined) => number | null;
}

/** Styles based on each other are followed this far; office programs go a handful deep. */
const maxStyleChain = 50;

export function readOdtStyles(roots: readonly (XmlElement | undefined)[]): OdtStyles {
  const styles = new Map<string, StyleDef>();
  const lists = new Map<string, ListStyle>();
  const fonts = new Map<string, string>();
  const keyOf = (family: string, name: string) => `${family}\u0000${name}`;
  for (const root of roots) {
    for (const face of childElements(firstChild(root, "office:font-face-decls") ?? emptyElement, "style:font-face")) {
      const family = face.attrs["svg:font-family"];
      if (family !== undefined && face.attrs["style:name"] !== undefined) fonts.set(face.attrs["style:name"], family);
    }
  }
  for (const root of roots) {
    for (const group of ["office:automatic-styles", "office:styles"]) {
      for (const style of childElements(firstChild(root, group) ?? emptyElement)) {
        const name = style.attrs["style:name"];
        if (name === undefined) continue;
        if (style.name === "text:list-style") {
          if (!lists.has(name)) lists.set(name, { name: style.attrs["style:display-name"] ?? name, levels: readLevels(style) });
        } else if (style.name === "style:style") {
          const key = keyOf(style.attrs["style:family"] ?? "", name);
          if (!styles.has(key)) styles.set(key, readStyle(style, name, group === "office:automatic-styles", fonts));
        }
      }
    }
  }

  /** The style and the styles it is based on, nearest first. A style nobody describes still has its name. */
  const chainOf = (family: string, name: string): StyleDef[] => {
    const chain: StyleDef[] = [];
    const seen = new Set<string>();
    for (let next: string | undefined = name; next !== undefined && !seen.has(next) && chain.length < maxStyleChain; ) {
      seen.add(next);
      const style: StyleDef = styles.get(keyOf(family, next)) ?? { ...plainStyle, name: decodedStyleName(next) };
      chain.push(style);
      next = style.parent;
    }
    return chain;
  };

  const paragraphs = new Map<string, ParagraphLook>();
  const runs = new Map<string, RunLook>();
  return {
    paragraph: (name) => {
      if (name === undefined) return plainParagraph;
      let look = paragraphs.get(name);
      if (!look) paragraphs.set(name, (look = paragraphLook(chainOf("paragraph", name))));
      return look;
    },
    run: (name) => {
      if (name === undefined) return {};
      let look = runs.get(name);
      if (!look) runs.set(name, (look = runLook(chainOf("text", name))));
      return look;
    },
    list: (name) => (name === undefined ? undefined : lists.get(name)),
    columnWidth: (name) => (name === undefined ? null : (styles.get(keyOf("table-column", name))?.columnWidth ?? null)),
  };
}

export const emptyElement: XmlElement = { name: "", attrs: {}, children: [] };
const plainStyle: StyleDef = { name: "", parent: undefined, isAutomatic: false, look: {}, align: undefined, outlineLevel: undefined, hasRule: undefined, columnWidth: null, indent: null };
const plainParagraph: ParagraphLook = { role: { kind: "paragraph" }, look: {}, align: undefined, hasRule: false, isTableHeading: false, indent: 0 };

/** `Heading_20_1` names the style "Heading 1". */
function decodedStyleName(name: string): string {
  return name.replace(/_([0-9a-f]{1,6})_/gi, (whole, hex: string) => {
    const code = parseInt(hex, 16);
    return code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function paragraphLook(chain: readonly StyleDef[]): ParagraphLook {
  const look: RunLook = {};
  let align: Align | undefined;
  let indent: number | null = null;
  for (const style of chain) {
    // What a style from the list looks like belongs to that style; only formatting by hand becomes marks.
    if (!style.isAutomatic) break;
    for (const [key, value] of Object.entries(style.look)) if (!Object.hasOwn(look, key)) Object.assign(look, { [key]: value });
    align ??= style.align;
    indent ??= style.indent;
  }
  return { role: roleOf(chain), look, align, hasRule: chain.find((style) => style.hasRule !== undefined)?.hasRule === true, isTableHeading: chain.some((style) => /^table ?heading$/i.test(style.name)), indent: indent ?? 0 };
}

function roleOf(chain: readonly StyleDef[]): ParagraphLook["role"] {
  const level = chain.find((style) => style.outlineLevel !== undefined)?.outlineLevel;
  if (level !== undefined && level >= 1) return { kind: "heading", level: Math.min(level, 6) };
  for (const { name } of chain) {
    const heading = headingStyle.exec(name);
    if (heading) return { kind: "heading", level: Math.min(Number(heading[1]), 6) };
    if (titleStyle.test(name)) return { kind: "heading", level: 1 };
    const language = codeBlockLanguage(name);
    if (language !== undefined) return { kind: "codeBlock", language };
    if (codeStyle.test(name)) return { kind: "code" };
    if (quoteStyle.test(name)) return { kind: "quote" };
    if (/^(caption|table)$/i.test(name)) return { kind: "caption" };
  }
  return { kind: "paragraph" };
}

function runLook(chain: readonly StyleDef[]): RunLook {
  const look: RunLook = {};
  for (const style of [...chain].reverse()) {
    if (linkStyle.test(style.name)) continue;
    const isCode = look.code === true;
    Object.assign(look, style.look);
    // A font chosen by hand doesn't undo a style that says code.
    if (isCode || codeCharStyle.test(style.name)) look.code = true;
  }
  return look;
}

function readStyle(style: XmlElement, name: string, isAutomatic: boolean, fonts: ReadonlyMap<string, string>): StyleDef {
  const paragraph = firstChild(style, "style:paragraph-properties")?.attrs ?? {};
  const outline = style.attrs["style:default-outline-level"];
  const textAlign = paragraph["fo:text-align"];
  const width = lengthInPixels(firstChild(style, "style:table-column-properties")?.attrs["style:column-width"]);
  const isDrawn = (border: string | undefined) => border !== undefined && !/^\s*(none|hidden|0(\.0*)?(pt|cm|in|mm)?)(\s|$)/.test(border);
  const hasBorder = Object.keys(paragraph).some((attr) => attr.startsWith("fo:border"));
  return {
    name: style.attrs["style:display-name"] ?? decodedStyleName(name),
    parent: style.attrs["style:parent-style-name"] || undefined,
    isAutomatic,
    look: readRunLook(firstChild(style, "style:text-properties"), fonts),
    align: textAlign === "center" ? "center" : textAlign === "end" || textAlign === "right" ? "right" : textAlign === "start" || textAlign === "left" ? "left" : undefined,
    outlineLevel: outline ? Number(outline) || undefined : undefined,
    hasRule: hasBorder ? isDrawn(paragraph["fo:border-bottom"]) && !isDrawn(paragraph["fo:border-top"]) && !isDrawn(paragraph["fo:border-left"]) : undefined,
    indent: lengthInPixels(paragraph["fo:margin-left"]),
    columnWidth: width === null ? null : Math.max(1, Math.round(width)),
  };
}

function readRunLook(props: XmlElement | undefined, fonts: ReadonlyMap<string, string>): RunLook {
  const look: RunLook = {};
  if (!props) return look;
  const attr = (name: string) => props.attrs[name];
  const weight = attr("fo:font-weight");
  if (weight !== undefined) look.bold = weight === "bold" || Number(weight) >= 600;
  const slant = attr("fo:font-style");
  if (slant !== undefined) look.italic = slant === "italic" || slant === "oblique";
  const underline = attr("style:text-underline-style") ?? attr("style:text-underline-type");
  if (underline !== undefined) look.underline = underline !== "none";
  const strike = attr("style:text-line-through-style") ?? attr("style:text-line-through-type");
  if (strike !== undefined) look.strike = strike !== "none";
  const position = attr("style:text-position");
  if (position !== undefined) {
    const raise = /^\s*super/.test(position) ? 1 : /^\s*sub/.test(position) ? -1 : parseFloat(position);
    look.superscript = raise > 0;
    look.subscript = raise < 0;
  }
  const face = attr("style:font-name");
  const font = attr("fo:font-family") ?? (face !== undefined ? (fonts.get(face) ?? face) : undefined);
  if (font !== undefined) look.code = monospaceFont.test(font.split(",", 1)[0]!.trim().replace(/^(['"])(.*)\1$/s, "$2"));
  const background = attr("fo:background-color")?.toLowerCase();
  if (background !== undefined) look.highlight = !/^#[0-9a-f]{6}$/.test(background) || background === "#ffffff" ? false : background === defaultHighlightHex ? null : background;
  return look;
}

function readLevels(listStyle: XmlElement): Map<number, ListLevel> {
  const levels = new Map<number, ListLevel>();
  for (const level of childElements(listStyle)) {
    const number = Number(level.attrs["text:level"]);
    if (!Number.isInteger(number)) continue;
    if (level.name === "text:list-level-style-number") {
      levels.set(number, { kind: level.attrs["style:num-format"] ? "ordered" : "none", char: "", start: listNumber(level.attrs["text:start-value"]) ?? 1 });
    } else if (level.name === "text:list-level-style-bullet" || level.name === "text:list-level-style-image") {
      levels.set(number, { kind: "bullet", char: level.attrs["text:bullet-char"] ?? "", start: 1 });
    }
  }
  return levels;
}

/** A list's first number: whole and at least 0. */
export function listNumber(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d{1,9}$/.test(value)) return undefined;
  return Number(value);
}

const pixelsPerUnit: Readonly<Record<string, number>> = { in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 96 / 72, pc: 16, px: 1 };

/** An ODF length ("2.5cm") in CSS pixels; null for anything but a positive length. */
export function lengthInPixels(length: string | undefined): number | null {
  const match = /^\s*(\d{1,9}(?:\.\d{0,20})?|\.\d{1,20})(in|cm|mm|pt|pc|px)\s*$/.exec(length ?? "");
  const pixels = match ? Number(match[1]) * pixelsPerUnit[match[2]!]! : 0;
  return pixels > 0 ? pixels : null;
}
