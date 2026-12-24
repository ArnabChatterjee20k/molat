// Equations in .odt files: an embedded formula object with MathML, and beside it the same in StarMath, the notation of
// LibreOffice's equation editor. LibreOffice reads that one when it is there. Its MathML reader drops accents and
// writes some operators as "¿".
import { mathMarkup, readTex, type MathNode } from "@molat/engine/math";
import { childElements, decodeXmlBytes, escapeText, firstChild, parseXml, textOf, xmlDeclaration, XmlSyntaxError, type XmlElement } from "../xml.ts";

/** How LibreOffice names its notation. */
const starMathEncoding = "StarMath 5.0";

/** The content.xml of a formula object; null when the TeX can't be drawn. */
export function equationXml(tex: string, isBlock: boolean): string | null {
  const reading = readTex(tex);
  if (!reading.ok) return null;
  const end = "</semantics></math>";
  const markup = mathMarkup(reading.math, tex, isBlock);
  return `${xmlDeclaration}${markup.slice(0, -end.length)}<annotation encoding="${starMathEncoding}">${escapeText(starMath(reading.math))}</annotation>${end}`;
}

// ---- StarMath ----

/** Operators with a word or sign of their own. They need something on both sides. */
const infixes: ReadonlyMap<string, string> = new Map([
  ["+", "+"], ["−", "-"], ["±", "+-"], ["∓", "-+"], ["=", "="], ["<", "<"], [">", ">"], ["≤", "<="], ["≥", ">="], ["≠", "<>"],
  ["×", "times"], ["⋅", "cdot"], ["÷", "div"], ["∈", "in"], ["∉", "notin"], ["⊂", "subset"], ["⊆", "subseteq"], ["⊃", "supset"], ["⊇", "supseteq"], ["→", "toward"],
  ["≈", "approx"], ["∼", "sim"], ["≃", "simeq"], ["≡", "equiv"], ["∝", "prop"], ["∧", "and"], ["∨", "or"], ["∩", "intersection"], ["∪", "union"], ["∥", "parallel"],
  ["⟂", "ortho"],
]);
const largeSigns: ReadonlyMap<string, string> = new Map([["∑", "sum"], ["∏", "prod"], ["∐", "coprod"], ["∫", "int"], ["∬", "iint"], ["∭", "iiint"], ["∮", "lint"], ["∯", "llint"], ["∰", "lllint"]]);
const accentWords: ReadonlyMap<string, string> = new Map([["^", "hat"], ["ˇ", "check"], ["~", "tilde"], ["´", "acute"], ["`", "grave"], ["˙", "dot"], ["¨", "ddot"], ["⃛", "dddot"], ["˘", "breve"], ["¯", "bar"], ["→", "vec"], ["˚", "circle"]]);
const wideAccentWords: ReadonlyMap<string, string> = new Map([["^", "widehat"], ["~", "widetilde"], ["¯", "overline"], ["→", "widevec"]]);
const brackets: ReadonlyMap<string, string> = new Map([["(", "("], [")", ")"], ["[", "["], ["]", "]"], ["{", "lbrace"], ["}", "rbrace"], ["⟨", "langle"], ["⟩", "rangle"], ["⌊", "lfloor"], ["⌋", "rfloor"], ["⌈", "lceil"], ["⌉", "rceil"]]);

/** In quotes everything but `"` and `\` is just its characters, so no part of a formula can be taken for a command. Those two are written as signs that look the same. */
const quoted = (text: string): string => `"${text.replaceAll("\u00a0", " ").replaceAll('"', "”").replaceAll("\\", "∖")}"`;
const group = (node: MathNode): string => `{ ${starMath(node)} }`;
const isStretchyFence = (node: MathNode): boolean => node.tag === "mo" && node.attributes?.fence === "true";

/** A formula in StarMath, on one line. As deep as the formula, which `readTex` caps. */
export function starMath(math: MathNode): string {
  if (math.tag === "mrow" || math.tag === "mstyle" || math.tag === "mtd") return rowOf(math.children ?? []);
  return rowOf([math]);
}

function rowOf(nodes: readonly MathNode[]): string {
  let [from, to] = [0, nodes.length];
  let [left, right] = ["", ""];
  if (nodes.some(isStretchyFence)) {
    if (isStretchyFence(nodes[0]!)) left = nodes[from++]!.text!;
    if (to > from && isStretchyFence(nodes[to - 1]!)) right = nodes[--to]!.text!;
  }
  const words: string[] = [];
  /** Whether an operator can stand after what was written last. */
  let isAfterOperand = false;
  for (let i = from; i < to; i++) {
    const node = nodes[i]!;
    const canBeOperator: boolean = isOperator(node) && (isAfterOperand || signs.has(node.text!)) && startsOperand(nodes, i + 1, to);
    words.push(canBeOperator ? infixes.get(node.text!)! : wordOf(node));
    isAfterOperand = !isOperator(node) && node.tag !== "mspace" && !isLargeSign(node);
    // A large sign takes what comes next as its own, and fails without it.
    if (isLargeSign(node) && (!startsOperand(nodes, i + 1, to) || isOperator(nodes[i + 1]!))) words.push("{}");
  }
  const inner = words.filter((word) => word !== "").join(" ") || "{}";
  if (!left && !right) return inner;
  return `left ${bracket(left, true)} ${inner} right ${bracket(right, false)}`;
}

/** The sign of a sum or an integral. */
const largeSignOf = (node: MathNode): string | undefined => (node.tag === "mo" && node.attributes?.largeop === "true" ? (largeSigns.get(node.text!) ?? `oper ${node.text!}`) : undefined);

/** Whether a node is such a sign, with its limits or without. */
const isLargeSign = (node: MathNode): boolean => largeSignOf(/^(?:msub|msup|msubsup|munder|mover|munderover)$/.test(node.tag) ? node.children![0]! : node) !== undefined;

const isOperator = (node: MathNode): boolean => node.tag === "mo" && infixes.has(node.text!);
/** Those that can also stand before a value, as in -1. */
const signs: ReadonlySet<string> = new Set(["+", "−", "±", "∓"]);

/** Whether a value starts here, with a sign or without. */
function startsOperand(nodes: readonly MathNode[], at: number, to: number): boolean {
  const start = at < to && isOperator(nodes[at]!) && signs.has(nodes[at]!.text!) ? at + 1 : at;
  return start < to && nodes[start]!.tag !== "mspace" && !isOperator(nodes[start]!);
}

function bracket(text: string, isLeft: boolean): string {
  if (text === "|") return isLeft ? "lline" : "rline";
  if (text === "‖") return isLeft ? "ldline" : "rdline";
  if (text === "") return "none";
  // One it doesn't know stands beside the formula, at its usual size.
  return brackets.get(text) ?? `none ${quoted(text)}`;
}

function wordOf(node: MathNode): string {
  const { tag, text = "", attributes, children = [] } = node;
  const [base, first, second] = children;
  switch (tag) {
    case "mi":
      return (/^[A-Za-z]$/.test(text) || /^[α-ωϵϑϰϕϱϖ∞∂]$/.test(text)) && attributes?.mathvariant !== "normal" ? text : quoted(text);
    case "mn":
      return /^\d+(?:\.\d+)?$/.test(text) ? text : quoted(text);
    case "mo": {
      const sign = largeSignOf(node);
      if (sign) return sign;
      if (attributes?.minsize) return `size *${parseFloat(attributes.minsize)} ${quoted(text)}`;
      if (/^[()[\]]$/.test(text)) return `\\${text}`;
      return text === "" ? "" : quoted(text);
    }
    case "mtext":
      return quoted(text);
    case "mspace": {
      const width = parseFloat(attributes?.width ?? "0");
      return width <= 0 ? "" : width < 0.3 ? "`" : "~".repeat(Math.max(1, Math.round(width * 2)));
    }
    case "mfrac":
      return attributes?.linethickness === "0" ? `binom ${group(base!)} ${group(first!)}` : `{ ${group(base!)} over ${group(first!)} }`;
    case "msqrt":
      return `sqrt ${group(base!)}`;
    case "mroot":
      return `nroot ${group(first!)} ${group(base!)}`;
    case "msub":
      return `${baseOf(base!)} _ ${group(first!)}`;
    case "msup":
      return `${baseOf(base!)} ^ ${group(first!)}`;
    case "msubsup":
      return `${baseOf(base!)} _ ${group(first!)} ^ ${group(second!)}`;
    case "munder":
      return attributes?.accentunder ? accented(node) : withLimits(base!, first!, undefined);
    case "mover":
      return attributes?.accent ? accented(node) : withLimits(base!, undefined, first!);
    case "munderover":
      return withLimits(base!, first!, second!);
    case "mtable":
      return tableOf(node);
    case "mphantom":
      return `phantom ${group(base!)}`;
    case "menclose":
      // It has no boxes, but lines on each side.
      return `left lline overline { underline ${group(base!)} } right rline`;
    default:
      return group(node);
  }
}

const baseOf = (base: MathNode): string => largeSignOf(base) ?? group(base);

/** `{ a } underbrace { n }`: what a brace is labelled with is part of it. */
function braced(node: MathNode, label: string): string | null {
  const mark = node.attributes?.accentunder || node.attributes?.accent ? node.children![1]!.text : undefined;
  if (mark !== "⏟" && mark !== "⏞") return null;
  return `{ ${group(node.children![0]!)} ${mark === "⏟" ? "underbrace" : "overbrace"} ${label} }`;
}

function accented(node: MathNode): string {
  const [base, mark] = node.children!;
  const brace = braced(node, "{}");
  if (brace) return brace;
  if (node.tag === "munder") return `underline ${group(base!)}`;
  const word = (mark!.attributes?.stretchy === "true" ? wideAccentWords : accentWords).get(mark!.text!);
  return word ? `${word} ${group(base!)}` : `{ ${group(base!)} csup { ${quoted(mark!.text!)} } }`;
}

function withLimits(base: MathNode, below: MathNode | undefined, above: MathNode | undefined): string {
  const sign = largeSignOf(base);
  if (sign) return `${sign}${below ? ` from ${group(below)}` : ""}${above ? ` to ${group(above)}` : ""}`;
  const label = below && above ? undefined : (below ?? above);
  const brace = label && braced(base, group(label));
  if (brace) return brace;
  return `{ ${group(base)}${below ? ` csub ${group(below)}` : ""}${above ? ` csup ${group(above)}` : ""} }`;
}

function tableOf(table: MathNode): string {
  const rows = (table.children ?? []).map(({ children = [] }) => children);
  const width = Math.max(1, ...rows.map((cells) => cells.length));
  const cellOf = (cell: MathNode | undefined): string => {
    const align = cell?.attributes?.columnalign;
    const word = align === "left" ? "alignl " : align === "right" ? "alignr " : "";
    return cell ? `${word}${group(cell)}` : "{}";
  };
  return `matrix { ${rows.map((cells) => Array.from({ length: width }, (_, i) => cellOf(cells[i])).join(" # ")).join(" ## ")} }`;
}

// ---- Reading ----

/** What a formula object says: its TeX, or else its text as its own program wrote it. */
export type ReadEquation = { readonly tex: string } | { readonly text: string };

/** Bigger than any real formula. */
const maxEquationBytes = 1_000_000;

/**
 * Reads the content.xml of an embedded object; null when it isn't a formula, or is one that says nothing.
 * `description` is the frame's: we write the TeX there too, as LibreOffice keeps it when it saves the file but not the
 * TeX in the formula. It counts only while the formula is still the one we wrote for it.
 */
export function readEquation(bytes: Uint8Array, description: string): ReadEquation | null {
  // Embedded sheets and charts are content.xml files too, and can be large.
  if (bytes.length > maxEquationBytes) return null;
  const source = decodeXmlBytes(bytes);
  if (!/<(?:[\w.-]+:)?math[\s>]/.test(source.slice(0, 2_000))) return null;
  let math: XmlElement;
  try {
    math = parseXml(source);
  } catch (error) {
    // One broken formula doesn't cost the whole document.
    if (error instanceof XmlSyntaxError) return null;
    throw error;
  }
  if (math.name !== "math:math") return null;
  const semantics = firstChild(math, "math:semantics");
  const annotations = semantics ? childElements(semantics, "math:annotation") : [];
  const textIn = (encoding: RegExp): string => {
    const found = annotations.find(({ attrs }) => encoding.test(attrs.encoding ?? ""));
    return found ? textOf(found) : "";
  };
  const tex = textIn(/^(?:application|text)\/x-(?:la)?tex$/i);
  if (tex.trim() !== "") return { tex };
  const notation = textIn(/^StarMath/i).trim();
  if (notation !== "" && description.trim() !== "") {
    const reading = readTex(description);
    if (reading.ok && starMath(reading.math) === notation) return { tex: description };
  }
  const shown = notation || textOf((semantics && childElements(semantics)[0]) ?? math).replace(/\s+/g, " ").trim();
  return shown === "" ? null : { text: shown };
}
