// Reads TeX math into MathML nodes. One pass from left to right that never goes back: anything it doesn't know ends the
// read, and the formula is shown as its source. There are no macros, so the result is at most a few nodes per character.
import type { MathAttribute, MathNode, MathTag } from "./mathml.ts";
import { accents, delimiters, functions, identifiers, integrals, largeOperators, letterShapes, limitFunctions, operators, shapedLetter, spaces, type LetterShape } from "./symbols.ts";

/** The longest TeX that is drawn, in UTF-16 code units. Longer TeX is kept, and shown as its source. */
export const maxTexLength = 10_000;
/** The deepest a formula may nest, both as TeX and as MathML. */
export const maxMathDepth = 30;

export type TexReading = { readonly ok: true; readonly math: MathNode } | { readonly ok: false; /** Why it can't be drawn, for the person who wrote it. */ readonly problem: string };

class Unreadable extends Error {}

/** Reads `tex`, or says why it can't be drawn. Never throws. */
export function readTex(tex: string): TexReading {
  if (tex.trim() === "") return { ok: false, problem: "There is no formula yet." };
  if (tex.length > maxTexLength) return { ok: false, problem: `This formula is longer than ${maxTexLength} characters.` };
  // XML can't hold these, and no formula has them.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(tex) || /\p{Cs}/u.test(tex)) return { ok: false, problem: "This formula has a character that can't be drawn." };
  try {
    const math = new TexReader(tex).read();
    return isTooDeep(math) ? { ok: false, problem: tooDeepProblem } : { ok: true, math };
  } catch (error) {
    if (error instanceof Unreadable) return { ok: false, problem: error.message };
    throw error;
  }
}

const tooDeepProblem = "This formula nests too deeply.";

function isTooDeep(root: MathNode): boolean {
  const pending: [MathNode, number][] = [[root, 1]];
  while (pending.length > 0) {
    const [node, depth] = pending.pop()!;
    if (depth > maxMathDepth) return true;
    for (const child of node.children ?? []) pending.push([child, depth + 1]);
  }
  return false;
}

type Attributes = Partial<Record<MathAttribute, string>>;
const leaf = (tag: MathTag, text: string, attributes?: Attributes): MathNode => ({ tag, ...(attributes ? { attributes } : {}), text });
const branch = (tag: MathTag, children: readonly MathNode[], attributes?: Attributes): MathNode => ({ tag, ...(attributes ? { attributes } : {}), children });
const row = (nodes: readonly MathNode[]): MathNode => (nodes.length === 1 ? nodes[0]! : branch("mrow", nodes));
const space = (width: string): MathNode => branch("mspace", [], { width });
const fence = (text: string, isStretchy: boolean): MathNode => leaf("mo", text, isStretchy ? { fence: "true", stretchy: "true", symmetric: "true" } : { stretchy: "false", ...(/[|‖]/.test(text) ? { lspace: "0", rspace: "0" } : {}) });

/** One thing scripts can go on. */
interface Atom {
  readonly node: MathNode;
  /** Where its scripts go: beside it, above and below, or whichever suits where the formula is. */
  readonly limits?: "movable" | "always";
  readonly isFunction?: true;
}

/** A token: a command by its name, a character, or "" at the end. */
interface Token {
  readonly value: string;
  readonly isCommand: boolean;
  readonly end: number;
}

const sizes = new Map([["big", "1.2em"], ["Big", "1.8em"], ["bigg", "2.4em"], ["Bigg", "3em"]]);
const styleSwitches = new Map<string, Attributes>([
  ["displaystyle", { displaystyle: "true", scriptlevel: "0" }],
  ["textstyle", { displaystyle: "false", scriptlevel: "0" }],
  ["scriptstyle", { displaystyle: "false", scriptlevel: "1" }],
  ["scriptscriptstyle", { displaystyle: "false", scriptlevel: "2" }],
]);
/** Characters that are not drawn as they are typed, or need their spacing taken away. */
const typedOperators = new Map<string, MathNode>([
  ["-", leaf("mo", "−")],
  ["*", leaf("mo", "∗")],
  ["/", leaf("mo", "/", { lspace: "0", rspace: "0" })],
  [".", leaf("mo", ".", { lspace: "0", rspace: "0" })],
]);
const matrixFences = new Map<string, readonly [string, string]>([["matrix", ["", ""]], ["pmatrix", ["(", ")"]], ["bmatrix", ["[", "]"]], ["Bmatrix", ["{", "}"]], ["vmatrix", ["|", "|"]], ["Vmatrix", ["‖", "‖"]]]);
const isLetter = (value: string): boolean => /^[A-Za-z]$/.test(value);

class TexReader {
  private at = 0;
  private shape: LetterShape | null = null;
  private ahead: Token | null = null;
  private readonly tex: string;

  constructor(tex: string) {
    this.tex = tex;
  }

  read(): MathNode {
    const rows = this.rows(0);
    const rest = this.peek();
    if (rest.value !== "") this.fail(rest.value === "}" && !rest.isCommand ? "There is a } without its {." : `\\${rest.value} is missing its beginning.`);
    if (rows.length === 1 && rows[0]!.length === 1) return row(rows[0]![0]!);
    if (rows.some((cells) => cells.length > 1)) this.fail("An & belongs inside an environment such as aligned.");
    return this.grid(rows, () => "center", { displaystyle: "true" });
  }

  private fail(problem: string): never {
    throw new Unreadable(problem);
  }

  // --- Tokens ---

  /** The next token, with the white space and comments before it skipped. */
  private peek(): Token {
    if (this.ahead) return this.ahead;
    const { tex } = this;
    for (;;) {
      while (/\s/.test(tex[this.at] ?? "")) this.at++;
      if (tex[this.at] !== "%") break;
      const lineEnd = tex.indexOf("\n", this.at);
      this.at = lineEnd === -1 ? tex.length : lineEnd;
    }
    if (this.at >= tex.length) return (this.ahead = { value: "", isCommand: false, end: this.at });
    if (tex[this.at] !== "\\") {
      const value = String.fromCodePoint(tex.codePointAt(this.at)!);
      return (this.ahead = { value, isCommand: false, end: this.at + value.length });
    }
    let end = this.at + 1;
    while (isLetter(tex[end] ?? "")) end++;
    if (end === this.at + 1) end += tex.codePointAt(end)! > 0xffff ? 2 : 1;
    if (end > tex.length) this.fail("A \\ at the end names no command.");
    return (this.ahead = { value: tex.slice(this.at + 1, end).replace(/\s/, " "), isCommand: true, end });
  }

  private take(): Token {
    const token = this.peek();
    this.at = token.end;
    this.ahead = null;
    return token;
  }

  private isNext(value: string, isCommand = false): boolean {
    const token = this.peek();
    return token.value === value && token.isCommand === isCommand;
  }

  private takeIf(value: string, isCommand = false): boolean {
    if (!this.isNext(value, isCommand)) return false;
    this.take();
    return true;
  }

  /** What `pattern` (sticky) matches right here, taken; null when it doesn't. */
  private takeMatch(pattern: RegExp): string | null {
    pattern.lastIndex = this.at;
    const match = pattern.exec(this.tex);
    if (!match) return null;
    this.at = pattern.lastIndex;
    this.ahead = null;
    return match[0];
  }

  // --- Rows ---

  /** Nodes up to what ends this group, cell or row; `closer` is one more character that does. */
  private sequence(depth: number, closer = ""): MathNode[] {
    const nodes: MathNode[] = [];
    /** Where the last style command was: it holds for what follows it. */
    let style: { readonly attributes: Attributes; readonly from: number } | null = null;
    const endStyle = (): void => {
      if (style) nodes.push(branch("mstyle", nodes.splice(style.from), style.attributes));
    };
    let isAfterFunction = false;
    for (;;) {
      const { value, isCommand } = this.peek();
      if (value === "" || (isCommand ? /^(?:\\|cr|right|middle|end)$/.test(value) : value === "}" || value === "&" || value === closer)) break;
      const attributes = isCommand ? styleSwitches.get(value) : undefined;
      if (attributes) {
        this.take();
        endStyle();
        style = { attributes, from: nodes.length };
        continue;
      }
      const atom: Atom = !isCommand && (value === "^" || value === "_" || value === "'") ? { node: branch("mrow", []) } : this.atom(depth);
      const node = this.withScripts(atom, depth);
      const previous = nodes.at(-1);
      // A thin space keeps "sin x" and "2 sin" apart; operators and fences bring their own.
      if (previous && (isAfterFunction || atom.isFunction) && !isOperator(previous) && !isOperator(node)) nodes.push(space("0.1667em"));
      nodes.push(node);
      isAfterFunction = atom.isFunction === true;
    }
    endStyle();
    return nodes;
  }

  /** Rows of cells, up to what ends them. A last row with nothing in it is left out. */
  private rows(depth: number): MathNode[][][] {
    const rows: MathNode[][][] = [[]];
    for (;;) {
      rows.at(-1)!.push(this.sequence(depth));
      if (this.takeIf("&")) continue;
      if (!this.takeIf("\\", true) && !this.takeIf("cr", true)) break;
      this.takeMatch(/\*?\s*\[\s*-?[\d.]+\s*(?:em|ex|pt|px|mm|cm|in)\s*\]/y);
      rows.push([]);
    }
    const last = rows.at(-1)!;
    if (rows.length > 1 && last.length === 1 && last[0]!.length === 0) rows.pop();
    return rows;
  }

  private grid(rows: readonly (readonly MathNode[][])[], alignOf: (column: number) => string, attributes?: Attributes): MathNode {
    return branch("mtable", rows.map((cells) => branch("mtr", cells.map((cell, column) => {
      const align = alignOf(column);
      return branch("mtd", cell, align === "center" ? undefined : { columnalign: align });
    }))), attributes);
  }

  // --- Atoms ---

  /** What a command such as `\frac` takes: a group, a command with what it takes, or one character. */
  private argument(depth: number): MathNode {
    const { value, isCommand } = this.peek();
    if (value === "" || (!isCommand && /^[}&^_]$/.test(value))) this.fail("Something is missing after a command, ^ or _.");
    if (!isCommand && /^[0-9]$/.test(value)) return this.number(this.take().value);
    return this.atom(depth + 1).node;
  }

  private group(depth: number): MathNode {
    this.take();
    const nodes = this.sequence(depth + 1);
    if (!this.takeIf("}")) this.fail("A { is never closed.");
    return row(nodes);
  }

  private number(digits: string): MathNode {
    return leaf("mn", this.shape && this.shape !== "upright" ? [...digits].map((digit) => shapedLetter(digit, this.shape!)).join("") : digits);
  }

  private letter(letter: string): MathNode {
    const { shape } = this;
    if (shape === null || shape === "italic") return leaf("mi", letter);
    return leaf("mi", shapedLetter(letter, shape), shape === "upright" ? { mathvariant: "normal" } : undefined);
  }

  private atom(depth: number): Atom {
    if (depth > maxMathDepth) this.fail(tooDeepProblem);
    const { value, isCommand } = this.peek();
    if (isCommand) return this.command(depth);
    if (value === "{") return { node: this.group(depth) };
    const digits = /^[0-9.]$/.test(value) ? this.takeMatch(/\d+(?:\.\d+)?|\.\d+/y) : null;
    if (digits) return { node: this.number(digits) };
    this.take();
    if (isLetter(value)) {
      // Upright letters side by side are one word.
      const word = this.shape === "upright" ? this.takeMatch(/[A-Za-z]+/y) : null;
      return { node: word ? leaf("mi", value + word) : this.letter(value) };
    }
    if (value === "$" || value === "#") this.fail(`A ${value} can't be used in a formula. Write \\${value} for the sign.`);
    if (value === "~") return { node: space("0.3333em") };
    if (/^[()[\]|]$/.test(value)) return { node: fence(value, false) };
    const typed = typedOperators.get(value);
    if (typed) return { node: typed };
    return { node: /^[\p{L}\p{M}]$/u.test(value) ? leaf("mi", value) : leaf("mo", value) };
  }

  private command(depth: number): Atom {
    const { value: name } = this.take();
    const identifier = identifiers.get(name);
    if (identifier) {
      const isUpright = /^[Α-Ω∇]$/.test(identifier);
      return { node: this.shape ? leaf("mi", shapedLetter(identifier, this.shape)) : leaf("mi", identifier, isUpright ? { mathvariant: "normal" } : undefined) };
    }
    const operator = operators.get(name);
    if (operator) return { node: leaf("mo", operator) };
    const large = largeOperators.get(name);
    if (large) return { node: leaf("mo", large, { largeop: "true", movablelimits: "true" }), limits: "movable" };
    const integral = integrals.get(name);
    if (integral) return { node: leaf("mo", integral, { largeop: "true" }) };
    if (functions.has(name)) return { node: leaf("mi", name), isFunction: true };
    const limitFunction = limitFunctions.get(name);
    if (limitFunction) return { node: leaf("mo", limitFunction, { movablelimits: "true", lspace: "0", rspace: "0.1667em" }), limits: "movable", isFunction: true };
    const delimiter = delimiters.get(name);
    if (delimiter) return { node: fence(delimiter, false) };
    const width = spaces.get(name);
    if (width) return { node: space(width) };
    const shape = letterShapes.get(name);
    if (shape) return { node: this.shaped(shape, depth) };
    const accent = accents.get(name);
    if (accent) {
      const mark = leaf("mo", accent.mark, { stretchy: accent.isStretchy ? "true" : "false" });
      const inner = this.argument(depth);
      return { node: accent.isBelow ? branch("munder", [inner, mark], { accentunder: "true" }) : branch("mover", [inner, mark], { accent: "true" }), ...(/brace$/.test(name) ? { limits: "always" as const } : {}) };
    }
    const size = /^(big|Big|bigg|Bigg)[lrm]?$/.exec(name);
    if (size) {
      const height = sizes.get(size[1]!)!;
      return { node: leaf("mo", this.delimiter(), { stretchy: "true", symmetric: "true", minsize: height, maxsize: height }) };
    }
    if (/^[%&$#_]$/.test(name)) return { node: leaf("mi", name) };
    switch (name) {
      case "frac":
        return { node: this.fraction(depth) };
      case "dfrac":
      case "cfrac":
        return { node: branch("mstyle", [this.fraction(depth)], { displaystyle: "true" }) };
      case "tfrac":
        return { node: branch("mstyle", [this.fraction(depth)], { displaystyle: "false" }) };
      case "binom":
      case "dbinom":
      case "tbinom":
        return { node: branch("mrow", [fence("(", true), this.fraction(depth, { linethickness: "0" }), fence(")", true)]) };
      case "sqrt": {
        if (!this.takeIf("[")) return { node: branch("msqrt", [this.argument(depth)]) };
        const index = this.sequence(depth + 1, "]");
        if (!this.takeIf("]")) this.fail("The [ after \\sqrt is never closed.");
        return { node: branch("mroot", [this.argument(depth), row(index)]) };
      }
      case "left":
        return { node: this.fenced(depth) };
      case "begin":
        return { node: this.environment(depth) };
      case "text":
      case "textrm":
      case "textnormal":
      case "mbox":
        return { node: this.words("upright") };
      case "textbf":
        return { node: this.words("bold") };
      case "textit":
        return { node: this.words("italic") };
      case "operatorname": {
        const hasLimits = this.takeMatch(/\*/y) !== null;
        const { text } = this.words("upright");
        return hasLimits ? { node: leaf("mo", text!, { movablelimits: "true", lspace: "0", rspace: "0.1667em" }), limits: "movable", isFunction: true } : { node: leaf("mi", text!, text!.length === 1 ? { mathvariant: "normal" } : undefined), isFunction: true };
      }
      case "overset":
      case "stackrel": {
        const over = this.argument(depth);
        return { node: branch("mover", [this.argument(depth), over]) };
      }
      case "underset": {
        const under = this.argument(depth);
        return { node: branch("munder", [this.argument(depth), under]) };
      }
      case "xrightarrow":
      case "xleftarrow": {
        const arrow = leaf("mo", name === "xrightarrow" ? "→" : "←", { stretchy: "true" });
        const under = this.takeIf("[") ? row(this.sequence(depth + 1, "]")) : null;
        if (under && !this.takeIf("]")) this.fail(`The [ after \\${name} is never closed.`);
        const over = this.argument(depth);
        return { node: under ? branch("munderover", [arrow, under, over]) : branch("mover", [arrow, over]) };
      }
      case "substack": {
        if (!this.takeIf("{")) this.fail("\\substack needs its lines in { }.");
        const rows = this.rows(depth + 1);
        if (!this.takeIf("}")) this.fail("A { is never closed.");
        return { node: this.grid(rows, () => "center") };
      }
      case "phantom":
        return { node: branch("mphantom", [this.argument(depth)]) };
      case "boxed":
        return { node: branch("menclose", [branch("mstyle", [this.argument(depth)], { displaystyle: "true" })], { notation: "box" }) };
      case "mathop":
        return { node: this.argument(depth), limits: "always" };
      case "mathrel":
      case "mathbin":
      case "mathord":
      case "mathopen":
      case "mathclose":
      case "mathpunct":
      case "mathinner":
        return { node: this.argument(depth) };
      case "colon":
        return { node: leaf("mo", ":", { lspace: "0", rspace: "0.2222em" }) };
      case "bmod":
        return { node: leaf("mo", "mod", { lspace: "0.2222em", rspace: "0.2222em" }) };
      case "pmod":
        return { node: branch("mrow", [space("1em"), fence("(", false), leaf("mi", "mod"), space("0.3333em"), this.argument(depth), fence(")", false)]) };
      case "not": {
        const { node } = this.atom(depth + 1);
        if (node.text === undefined) this.fail("\\not needs a sign after it.");
        return { node: { ...node, text: `${node.text}\u0338` } };
      }
      case "notag":
      case "nonumber":
        return { node: branch("mrow", []) };
      default:
        return this.fail(`\\${name.slice(0, 40)} isn't supported here.`);
    }
  }

  private fraction(depth: number, attributes?: Attributes): MathNode {
    const over = this.argument(depth);
    return branch("mfrac", [over, this.argument(depth)], attributes);
  }

  /** What a font command applies to, in its letter shape. `{\bf x}` holds to the end of its group. */
  private shaped(shape: LetterShape, depth: number): MathNode {
    const outer = this.shape;
    this.shape = shape;
    const holdsToEnd = /\\(?:rm|bf)$/.test(this.tex.slice(Math.max(0, this.at - 3), this.at));
    const node = holdsToEnd ? row(this.sequence(depth + 1)) : this.argument(depth);
    this.shape = outer;
    return node;
  }

  private delimiter(): string {
    const { value, isCommand } = this.take();
    const found = isCommand ? (delimiters.get(value) ?? (/arrow$/i.test(value) ? operators.get(value) : undefined)) : value === "." ? "" : value === "<" ? "⟨" : value === ">" ? "⟩" : /^[()[\]|/]$/.test(value) ? value : undefined;
    return found ?? this.fail(value === "" ? "A bracket is missing at the end." : `${isCommand ? "\\" : ""}${value} isn't a bracket.`);
  }

  private fenced(depth: number): MathNode {
    const nodes: MathNode[] = [];
    const push = (text: string): void => void (text && nodes.push(fence(text, true)));
    push(this.delimiter());
    for (;;) {
      nodes.push(...this.sequence(depth + 1));
      const isMiddle = this.takeIf("middle", true);
      if (!isMiddle && !this.takeIf("right", true)) this.fail("A \\left is missing its \\right.");
      push(this.delimiter());
      if (!isMiddle) return branch("mrow", nodes);
    }
  }

  private environment(depth: number): MathNode {
    const nameOf = (): string => this.takeMatch(/\s*\{\s*[A-Za-z]{1,20}\*?\s*\}/y)?.replace(/[{}\s]/g, "") ?? this.fail("\\begin and \\end need the name of an environment in { }.");
    const name = nameOf();
    let columns: string[] = [];
    if (name === "array") {
      const spec = this.takeMatch(/\s*\{[\slcr]{1,200}\}/y);
      if (!spec) this.fail("The columns of an array are l, c and r only.");
      columns = [...spec!.replace(/[^lcr]/g, "")];
    }
    const rows = this.rows(depth + 1);
    if (!this.takeIf("end", true)) this.fail(`\\begin{${name}} is missing its \\end{${name}}.`);
    const end = nameOf();
    if (end !== name) this.fail(`\\begin{${name}} ends with \\end{${end}}.`);
    const fences = matrixFences.get(name);
    if (fences) {
      const grid = this.grid(rows, () => "center");
      return fences[0] ? branch("mrow", [fence(fences[0], true), grid, fence(fences[1], true)]) : grid;
    }
    switch (name.replace("*", "")) {
      case "smallmatrix":
        return branch("mstyle", [this.grid(rows, () => "center")], { scriptlevel: "1" });
      case "array":
        return this.grid(rows, (column) => ({ l: "left", r: "right" })[columns[column] ?? "c"] ?? "center");
      case "cases":
        return branch("mrow", [fence("{", true), this.grid(rows, () => "left")]);
      case "aligned":
      case "align":
      case "split":
      case "alignedat":
        return this.grid(rows, (column) => (column % 2 === 0 ? "right" : "left"), { displaystyle: "true", columnspacing: "0em" });
      case "gathered":
      case "gather":
      case "equation":
        return this.grid(rows, () => "center", { displaystyle: "true" });
      default:
        return this.fail(`The environment ${name} isn't supported here.`);
    }
  }

  /** The words in `{ }` after a command such as `\text`, as they are typed. */
  private words(shape: LetterShape): MathNode {
    if (!this.takeIf("{")) this.fail("A command for text needs it in { }.");
    let text = "";
    let open = 1;
    for (; this.at < this.tex.length; this.at++) {
      const char = this.tex[this.at]!;
      if (char === "{") open++;
      else if (char === "}") {
        if (--open === 0) {
          this.at++;
          return leaf("mtext", text);
        }
      } else if (char === "\\") {
        const next = this.tex[++this.at] ?? "";
        if (!/[\s{}$%&#_,;\\]/.test(next) || next === "\\") this.fail("Text in a formula can't hold commands.");
        text += /[\s,;]/.test(next) ? "\u00a0" : next;
      } else if (char === "$") this.fail("Text in a formula can't hold a formula.");
      // MathML drops ordinary spaces at the ends.
      else text += /\s|~/.test(char) ? "\u00a0" : shapedLetter(char, shape);
    }
    return this.fail("A { is never closed.");
  }

  // --- Scripts ---

  private withScripts({ node, limits }: Atom, depth: number): MathNode {
    let below: MathNode | null = null;
    let above: MathNode | null = null;
    let primes = 0;
    let base = node;
    for (;;) {
      if (this.takeIf("'")) {
        if (above) this.fail("A ' can't follow a ^.");
        primes++;
      } else if (this.takeIf("^")) {
        if (above) this.fail("There are two ^ in a row. Put the first part in { }.");
        above = this.argument(depth);
      } else if (this.takeIf("_")) {
        if (below) this.fail("There are two _ in a row. Put the first part in { }.");
        below = this.argument(depth);
      } else if (this.isNext("limits", true) || this.isNext("nolimits", true)) {
        limits = this.take().value === "limits" ? "always" : undefined;
        if (base.tag === "mo") base = { ...base, attributes: { ...base.attributes, movablelimits: "false" } };
      } else break;
    }
    if (primes > 0) {
      const marks = leaf("mo", primes <= 3 ? "′″‴"[primes - 1]! : "′".repeat(primes), { lspace: "0", rspace: "0" });
      // Fonts draw ′ raised already: on its own it goes beside the base, not above it as well.
      if (!above && !below) return branch("mrow", [base, marks]);
      above = above ? branch("mrow", [marks, above]) : marks;
    }
    if (below && above) return branch(limits ? "munderover" : "msubsup", [base, below, above]);
    if (below) return branch(limits ? "munder" : "msub", [base, below]);
    return above ? branch(limits ? "mover" : "msup", [base, above]) : base;
  }
}

/** Whether a node is an operator, with scripts or without: it brings the space around it. */
function isOperator(node: MathNode): boolean {
  let core = node;
  while (/^(?:msu|mun|mov)/.test(core.tag)) core = core.children![0]!;
  return core.tag === "mo" || core.tag === "mspace" || (core.tag === "mrow" && core.children?.[0]?.attributes?.fence === "true");
}
