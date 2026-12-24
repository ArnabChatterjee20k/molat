// Formulas as Office math (OMML), which Word and PowerPoint show as equations that can be edited. Loaded only for a
// document that has math; docx/equation-tex.ts reads it back.
import { functions, maxDrawnMath, readTex, type MathNode } from "@molat/engine/math";
import { el, escapeText } from "./xml.ts";

/** The properties of a run in the file's own form; letters that stand for a value are slanted. */
export type RunProperties = (isSlanted: boolean) => string;

const val = (name: string, value: string | number): string => el(`m:${name}`, { "m:val": value });
const properties = (name: string, inner: string): string => (inner === "" ? "" : el(`m:${name}Pr`, undefined, inner));
const childrenOf = (node: MathNode): readonly MathNode[] => node.children ?? [];
/** Word draws a dotted box for a part with nothing in it, and none for this. */
const unseen = "\u200b";
const upright = val("sty", "p");
/** Sums and functions hold what follows them; past this many in each other the rest is written beside them. */
const maxHeldTerms = 8;

const accentMarks = new Map([["^", "\u0302"], ["ˇ", "\u030c"], ["~", "\u0303"], ["´", "\u0301"], ["`", "\u0300"], ["˙", "\u0307"], ["¨", "\u0308"], ["\u20db", "\u20db"], ["˘", "\u0306"], ["¯", "\u0305"], ["→", "\u20d7"], ["←", "\u20d6"], ["˚", "\u030a"]]);
/** The space character closest to each width, in em. */
const spaceCharacters = new Map([["0.1667em", "\u2009"], ["0.2222em", "\u205f"], ["0.25em", "\u2005"], ["0.2778em", "\u2004"], ["0.3333em", "\u00a0"], ["0.5em", "\u2002"], ["1em", "\u2003"], ["2em", "\u2003\u2003"]]);

/** How many parts Office math has room for; a file with more is damaged. */
const maxLines = 64;
const maxColumns = 64;
const maxRows = 256;
const maxBracketParts = 64;
/** Cells in all tables of a formula: one long row makes every row as long. */
const maxTableCells = 20_000;

/** Characters of TeX written as equations in one document: some 5,000 formulas of 50. Past this they stay code, which costs next to nothing. */
export const maxWrittenTex = 250_000;
/** Stand for the properties of a slanted run and of an upright one. No TeX has them: XML can't hold them. */
const [slantedRun, uprightRun] = ["\u0001", "\u0002"];

/** About how long the properties of a run are. */
const runLength = 120;

/** A formula as XML, without the properties of its runs, and about how long it is with them. */
interface Written {
  readonly xml: string;
  readonly length: number;
}

/** Writes the formulas of one document: up to maxWrittenTex characters of TeX, and about `maxXml` of XML. */
export class OfficeMath {
  #left: number;
  #texLeft = maxWrittenTex;
  readonly #written = new Map<string, Written | null>();
  /** How many equations of each TeX were promised by `reserve` and not written yet. */
  readonly #reserved = new Map<string, number>();

  constructor(maxXml = maxDrawnMath) {
    this.#left = maxXml;
  }

  /** Whether `tex` can be written as an equation of its own. If so, there is room for it when `xml` asks for it. */
  reserve(tex: string): boolean {
    if (!this.#take(tex, true)) return false;
    this.#reserved.set(tex, (this.#reserved.get(tex) ?? 0) + 1);
    return true;
  }

  /** `tex` as an `m:oMath` (`isBlock`: in an `m:oMathPara`), or null when it can't be drawn, Office has no room for it or the document has had its share. */
  xml(tex: string, isBlock: boolean, runProperties: RunProperties): string | null {
    const reserved = isBlock ? (this.#reserved.get(tex) ?? 0) : 0;
    if (reserved > 0) this.#reserved.set(tex, reserved - 1);
    const written = reserved > 0 ? this.#bare(tex, true) : this.#take(tex, isBlock);
    return written && written.xml.replaceAll(slantedRun, runProperties(true)).replaceAll(uprightRun, runProperties(false));
  }

  /** The formula, when there is room for it, which it then takes. */
  #take(tex: string, isBlock: boolean): Written | null {
    if (this.#left <= 0) return null;
    const written = this.#bare(tex, isBlock);
    if (written) this.#left -= written.length;
    return this.#left < 0 ? null : written;
  }

  #bare(tex: string, isBlock: boolean): Written | null {
    const key = `${isBlock ? "block" : "line"} ${tex}`;
    let written = this.#written.get(key);
    if (written === undefined) {
      this.#texLeft -= tex.length;
      written = this.#texLeft < 0 ? null : this.#write(tex, isBlock);
      this.#written.set(key, written);
    }
    return written;
  }

  #write(tex: string, isBlock: boolean): Written | null {
    const reading = readTex(tex);
    if (!reading.ok) return null;
    const writer = new Writer(isBlock);
    const math = el("m:oMath", undefined, writer.row([reading.math]));
    const length = math.length + writer.runCount * runLength;
    if (!writer.fits) {
      // The work was done all the same, so it counts.
      this.#left -= length;
      return null;
    }
    // Nothing to see, such as {}: its TeX says more.
    if (math === "<m:oMath/>") return null;
    return { xml: isBlock ? el("m:oMathPara", undefined, math) : math, length };
  }
}

/** Characters of one style, waiting for more of the same: they are one run. */
interface Leaf {
  readonly text: string;
  readonly style: string;
}

/** Recurses as deep as a formula nests, which `readTex` caps. */
class Writer {
  readonly #isBlock: boolean;
  #cells = 0;
  /** False once a structure has more parts than Office math has room for. */
  fits = true;
  runCount = 0;
  /** How many sums and functions hold what is being written. */
  #held = 0;

  constructor(isBlock: boolean) {
    this.#isBlock = isBlock;
  }

  /** What a part of a structure holds. */
  #part(node: MathNode | undefined): string {
    return (node && this.row([node])) || this.#run({ text: unseen, style: "" });
  }

  row(nodes: readonly MathNode[]): string {
    const flat = nodes.flatMap(function inRow(node): readonly MathNode[] {
      const isPlain = node.tag === "mstyle" || (node.tag === "mrow" && !isStretched(node.children?.[0]) && !isStretched(node.children?.at(-1)));
      return isPlain ? childrenOf(node).flatMap(inRow) : [node];
    });
    let xml = "";
    let waiting: Leaf | null = null;
    const endRun = (): void => {
      if (waiting) xml += this.#run(waiting);
      waiting = null;
    };
    for (let i = 0; i < flat.length; i++) {
      const node = flat[i]!;
      const leaf = leafOf(node);
      const isFunction = isFunctionName(coreOf(node));
      if (this.#held < maxHeldTerms && (isFunction || isLargeSign(coreOf(node)))) {
        // The thin space after a function's name comes with the structure.
        const from = isFunction && flat[i + 1]?.tag === "mspace" ? i + 2 : i + 1;
        const to = endOfTerm(flat, from);
        if (to > from) {
          this.#held++;
          const term = this.row(flat.slice(from, to));
          this.#held--;
          if (term) {
            endRun();
            xml += isFunction ? el("m:func", undefined, this.#of("fName", node) + el("m:e", undefined, term)) : this.#large(node, term);
            i = to - 1;
            continue;
          }
        }
      }
      // The one before the name does too.
      if (node.tag === "mspace" && node.attributes?.width === "0.1667em" && flat[i + 1] && isFunctionName(coreOf(flat[i + 1]!))) continue;
      if (!leaf) {
        endRun();
        // Indexes before a letter: Word has them on the letter.
        if (/^msu(?:b|p|bsup)$/.test(node.tag) && isNothing(node.children![0]!) && flat[i + 1]) xml += this.#before(node, flat[++i]!);
        else xml += this.#structure(node);
        continue;
      }
      if (waiting && (waiting as Leaf).style !== leaf.style) endRun();
      waiting = { text: ((waiting as Leaf | null)?.text ?? "") + leaf.text, style: leaf.style };
    }
    endRun();
    return xml;
  }

  #run({ text, style }: Leaf): string {
    if (text === "") return "";
    this.runCount++;
    return el("m:r", undefined, properties("r", style) + (style === "" ? slantedRun : uprightRun) + `<m:t xml:space="preserve">${escapeText(text)}</m:t>`);
  }

  /** A sign in the properties of a structure, where the format takes one character. */
  #sign(name: string, sign: string): string {
    if (sign.length > 1) this.fits = false;
    return val(name, sign);
  }

  #of(name: string, node: MathNode | undefined): string {
    return el(`m:${name}`, undefined, this.#part(node));
  }

  /** A sum, a product or an integral, with what it is over. */
  #large(node: MathNode, term: string): string {
    const [first, second] = childrenOf(node).slice(1);
    const hasBoth = second !== undefined;
    const isBelow = node.tag === "msub" || node.tag === "munder";
    const [below, above] = hasBoth ? [first, second] : isBelow ? [first, undefined] : [undefined, first];
    const sign = coreOf(node);
    // In a line of text the limits of a sum go beside it, as in TeX.
    const areBeside = node.tag.startsWith("ms") || (!this.#isBlock && sign.attributes?.movablelimits === "true");
    const settings = this.#sign("chr", sign.text!) + val("limLoc", areBeside ? "subSup" : "undOvr") + (below ? "" : val("subHide", 1)) + (above ? "" : val("supHide", 1));
    return el("m:nary", undefined, properties("nary", settings) + (below ? this.#of("sub", below) : el("m:sub")) + (above ? this.#of("sup", above) : el("m:sup")) + el("m:e", undefined, term));
  }

  #before(node: MathNode, base: MathNode): string {
    const [, first, second] = childrenOf(node);
    const [below, above] = node.tag === "msup" ? [undefined, first] : [first, second];
    return el("m:sPre", undefined, this.#of("sub", below) + this.#of("sup", above) + this.#of("e", base));
  }

  #structure(node: MathNode): string {
    const all = childrenOf(node);
    const [a, b, c] = all;
    const inside = (): string => el("m:e", undefined, this.row(all) || this.#part(undefined));
    switch (node.tag) {
      case "mfrac":
        return el("m:f", undefined, properties("f", node.attributes?.linethickness === "0" ? val("type", "noBar") : "") + this.#of("num", a) + this.#of("den", b));
      case "msqrt":
        return el("m:rad", undefined, properties("rad", val("degHide", 1)) + el("m:deg") + inside());
      case "mroot":
        return el("m:rad", undefined, this.#of("deg", b) + this.#of("e", a));
      case "msub":
        return el("m:sSub", undefined, this.#of("e", a) + this.#of("sub", b));
      case "msup":
        return el("m:sSup", undefined, this.#of("e", a) + this.#of("sup", b));
      case "msubsup":
        return el("m:sSubSup", undefined, this.#of("e", a) + this.#of("sub", b) + this.#of("sup", c));
      case "munderover":
        return el("m:limUpp", undefined, el("m:e", undefined, el("m:limLow", undefined, this.#of("e", a) + this.#of("lim", b))) + this.#of("lim", c));
      case "munder":
      case "mover":
        return this.#marked(node, node.tag === "munder");
      case "mtable":
        return this.#table(node);
      case "mphantom":
        return el("m:phant", undefined, properties("phant", val("show", 0)) + inside());
      case "menclose":
        return el("m:borderBox", undefined, inside());
      default:
        return this.#fenced(all);
    }
  }

  /** An accent, a line, a brace, or one thing over or under another. */
  #marked(node: MathNode, isBelow: boolean): string {
    const [base, mark] = childrenOf(node);
    const { accent, accentunder } = node.attributes ?? {};
    if (!accent && !accentunder) return el(isBelow ? "m:limLow" : "m:limUpp", undefined, this.#of("e", base) + this.#of("lim", mark));
    const sign = mark!.text!;
    const place = isBelow ? "bot" : "top";
    if (sign === "_" || (sign === "¯" && mark!.attributes?.stretchy === "true")) return el("m:bar", undefined, properties("bar", val("pos", place)) + this.#of("e", base));
    const combining = isBelow ? undefined : accentMarks.get(sign);
    if (combining) return el("m:acc", undefined, properties("acc", this.#sign("chr", combining)) + this.#of("e", base));
    return el("m:groupChr", undefined, properties("groupChr", this.#sign("chr", sign) + val("pos", place) + val("vertJc", isBelow ? "top" : "bot")) + this.#of("e", base));
  }

  /** Brackets that grow, around what may be parted by signs that grow with them. */
  #fenced(all: readonly MathNode[]): string {
    const [open, close] = [isStretched(all[0]), all.length > 1 && isStretched(all.at(-1))];
    const parts: MathNode[][] = [[]];
    let separator = "";
    for (const node of all.slice(open ? 1 : 0, close ? -1 : undefined)) {
      // Word has one sign for all the parts; another one stays inside its part.
      if (isStretched(node) && (separator === "" || separator === node.text)) {
        separator = node.text!;
        parts.push([]);
      } else parts.at(-1)!.push(node);
    }
    if (parts.length > maxBracketParts) this.fits = false;
    const settings = this.#sign("begChr", open ? all[0]!.text! : "") + (separator && this.#sign("sepChr", separator)) + this.#sign("endChr", close ? all.at(-1)!.text! : "");
    return el("m:d", undefined, properties("d", settings) + parts.map((part) => el("m:e", undefined, this.row(part) || this.#part(undefined))).join(""));
  }

  #table(node: MathNode): string {
    const rows = childrenOf(node).map(childrenOf);
    const cell = (at: MathNode | undefined): string => (at && this.row(childrenOf(at))) || this.#part(undefined);
    if (node.attributes?.columnspacing === "0em") {
      // Lines aligned at their marks.
      if (rows.length > maxLines) this.fits = false;
      const mark = this.#run({ text: "&", style: "" });
      return el("m:eqArr", undefined, rows.map((cells) => el("m:e", undefined, cells.map((each) => this.row(childrenOf(each))).join(mark) || this.#part(undefined))).join(""));
    }
    const width = Math.max(...rows.map((cells) => cells.length));
    this.#cells += width * rows.length;
    if (width > maxColumns || rows.length > maxRows || this.#cells > maxTableCells) this.fits = false;
    if (!this.fits) return "";
    const alignOf = (column: number): string => rows.find((cells) => cells[column])?.[column]!.attributes?.columnalign ?? "center";
    const columns = Array.from({ length: width }, (_, column) => el("m:mc", undefined, el("m:mcPr", undefined, val("count", 1) + val("mcJc", alignOf(column))))).join("");
    const lines = rows.map((cells) => el("m:mr", undefined, Array.from({ length: width }, (_, column) => el("m:e", undefined, cell(cells[column]))).join("")));
    return el("m:m", undefined, properties("m", el("m:mcs", undefined, columns)) + lines.join(""));
  }
}

const isStretched = (node: MathNode | undefined): boolean => node?.tag === "mo" && node.attributes?.fence === "true";
const isNothing = (node: MathNode): boolean => node.tag === "mrow" && childrenOf(node).length === 0;

/** What scripts are on. */
function coreOf(node: MathNode): MathNode {
  return /^(?:msu|mun|mov)/.test(node.tag) && !node.attributes?.accent && !node.attributes?.accentunder ? node.children![0]! : node;
}

/** A sum, an integral and the like. One struck through is two characters, which the format has no place for: it is written as text. */
const isLargeSign = ({ text = "", attributes }: MathNode): boolean => attributes?.largeop !== undefined && text.length === 1;

/** `sin`, `lim` and the like. */
const isFunctionName = ({ tag, text, attributes }: MathNode): boolean => (tag === "mi" ? functions.has(text!) : tag === "mo" && attributes?.movablelimits !== undefined && !attributes.largeop);

/** Where what a sum or a function is over ends: at the next sign outside brackets, or at the end. */
function endOfTerm(nodes: readonly MathNode[], from: number): number {
  let open = 0;
  for (let i = from; i < nodes.length; i++) {
    const { tag, text = "", attributes } = nodes[i]!;
    if (tag !== "mo") continue;
    if (/^[([{⟨⌊⌈]$/.test(text)) open++;
    else if (/^[)\]}⟩⌋⌉]$/.test(text)) {
      if (--open < 0) return i;
    } else if (open === 0 && !attributes?.largeop && attributes?.movablelimits === undefined && !/^[|‖′″‴]/.test(text)) return i;
  }
  return nodes.length;
}

/** The characters of a leaf and how they are set; null for a structure. */
function leafOf({ tag, text = "", attributes }: MathNode): Leaf | null {
  switch (tag) {
    case "mi":
      // An & lines up equations unless it is marked as meant.
      if (text.includes("&")) return { text, style: el("m:lit") + upright };
      return { text, style: attributes?.mathvariant === "normal" || /^(?:..|[\u{1d400}-\u{1d7ff}])/u.test(text) ? upright : "" };
    case "mn":
      return { text, style: "" };
    case "mo":
      if (text === "mod") return { text: `\u205f${text}\u205f`, style: upright };
      return { text, style: (text.includes("&") ? el("m:lit") : "") + (/[A-Za-z&]/.test(text) ? upright : "") };
    case "mtext":
      return { text: text.replaceAll("\u00a0", " "), style: el("m:nor") };
    case "mspace":
      return { text: spaceCharacters.get(attributes?.width ?? "") ?? "", style: "" };
    default:
      return null;
  }
}
