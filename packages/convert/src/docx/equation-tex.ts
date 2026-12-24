// Word equations (OMML) as TeX. Loaded only for a file that has equations. What it writes has to be TeX Molat can
// draw: an equation with anything else in it is read as text by equation.ts, and so is one with tracked changes.
import { commandOf, functions, largeOperators, letterShapes, limitFunctions, maxMathDepth, maxTexLength, plainLetterOf, readTex, type LetterShape } from "@molat/engine/math";
import { childElements, firstChild, type XmlElement } from "../xml.ts";
import { shownText, unreadParts } from "./equation.ts";

/** TeX for a part of an equation, and what the part around it needs to know. */
interface Part {
  readonly tex: string;
  /** Whether a script or an accent after it holds for all of it, without braces. */
  readonly isOne?: boolean;
  /** Whether brackets around it grow. */
  readonly isTall?: boolean;
  /** Which of `_` and `^` it can still take, to go below and above it. */
  readonly takesLimits?: "_^" | "_" | "^" | undefined;
  /** Whether it ends in `^`, which no ' can follow. */
  readonly isRaised?: boolean;
  /** Whether it has an alignment mark. */
  readonly isAligned?: boolean;
  /** Whether it starts or ends in a word, and whether a space was typed there: TeX leaves out a space, and "if Q" needs it. */
  readonly startsInWord?: boolean | undefined;
  readonly endsInWord?: boolean | undefined;
  readonly hasSpaceBefore?: boolean | undefined;
  readonly hasSpaceAfter?: boolean | undefined;
  /** An arrow that can take text: its command, and the text below. */
  readonly arrow?: { readonly command: string; readonly below: string };
  /** A table, by its rows and how its columns are aligned; "" for the lines of an equation array. */
  readonly grid?: { readonly rows: string; readonly columns: string };
  /** One over the other with no line between them. */
  readonly stacked?: readonly [over: string, under: string];
  readonly depth?: number;
}

/** What can't be written as TeX. */
class Unwritable extends Error {}

const nothing: Part = { tex: "" };
const typedSpace: Part = { tex: "", hasSpaceBefore: true, hasSpaceAfter: true };
/** Stands for Word's alignment mark until the array it is in is written. */
const alignmentMark = "\ue000";

const spaces = new Map([["\u2009", "\\,"], ["\u200a", "\\,"], ["\u205f", "\\:"], ["\u2005", "\\ "], ["\u2004", "\\;"], ["\u00a0", "~"], ["\u2002", "\\enspace"], ["\u2003", "\\quad"]]);
/** Accents over one symbol, and over more than one where that has a command of its own. */
const accents = new Map([
  ["\u0302", ["hat", "widehat"]], ["^", ["hat", "widehat"]], ["\u0303", ["tilde", "widetilde"]], ["~", ["tilde", "widetilde"]], ["\u0304", ["bar", "overline"]], ["\u0305", ["bar", "overline"]], ["¯", ["bar", "overline"]], ["\u20d7", ["vec", "overrightarrow"]], ["→", ["vec", "overrightarrow"]],
  ["\u20d6", ["overleftarrow"]], ["\u0307", ["dot"]], ["\u0308", ["ddot"]], ["\u20db", ["dddot"]], ["\u0306", ["breve"]], ["\u030c", ["check"]], ["\u0301", ["acute"]], ["\u0300", ["grave"]], ["\u030a", ["mathring"]],
]);
const matrices = new Map([["()", "pmatrix"], ["[]", "bmatrix"], ["{}", "Bmatrix"], ["||", "vmatrix"], ["‖‖", "Vmatrix"]]);
const functionCommands = new Map([...[...functions].map((name) => [name, `\\${name}`] as const), ...[...limitFunctions].map(([name, drawn]) => [drawn, `\\${name}`] as const), ["mod", "\\bmod"]]);
const limitCommands: ReadonlySet<string> = new Set([...limitFunctions.keys(), ...largeOperators.keys()].map((name) => `\\${name}`));
const shapeCommands = new Map<LetterShape, string>([...letterShapes].reverse().map(([name, shape]) => [shape, name]));
const scripts = new Map<string | undefined, LetterShape>([["script", "script"], ["fraktur", "fraktur"], ["double-struck", "double-struck"], ["sans-serif", "sans-serif"], ["monospace", "monospace"]]);
const styles = new Map<string | undefined, LetterShape>([["p", "upright"], ["b", "bold"], ["bi", "bold-italic"]]);

/** Characters read as math in one file: some 5,000 equations of 50. Past this they are read as text, which costs next to nothing. */
export const maxEquationText = 250_000;

/** Reads the equations of one file as TeX, up to maxEquationText characters in all. */
export class EquationReading {
  #left = maxEquationText;

  /** The TeX of an `m:oMath`, or null when it can't be written as TeX that is drawn or the file has had its share. */
  tex(equation: XmlElement): string | null {
    if (this.#left < 0) return null;
    const elements = [equation];
    for (let i = 0; i < elements.length; i++) {
      this.#left -= shownText(elements[i]!).length;
      for (const child of elements[i]!.children) if (typeof child !== "string") elements.push(child);
    }
    return this.#left < 0 ? null : equationTex(equation);
  }
}

/** The TeX of an `m:oMath`, or null when it can't be written as TeX that is drawn. */
export function equationTex(equation: XmlElement): string | null {
  try {
    const written = writtenPart(equation).tex.replaceAll(alignmentMark, "\\&");
    const tex = trimmed(written);
    return readTex(tex).ok ? tex : null;
  } catch (error) {
    if (error instanceof Unwritable) return null;
    throw error;
  }
}

/** Writes the parts of an element before the element itself, with a list in place of recursion: files nest as they like. */
function writtenPart(root: XmlElement): Part {
  const elements = [root];
  for (let i = 0; i < elements.length; i++) {
    const element = elements[i]!;
    if (/^w:(?:ins|del|moveFrom|moveTo)$/.test(element.name)) throw new Unwritable();
    for (const child of element.children) if (typeof child !== "string") elements.push(child);
  }
  const parts = new Map<XmlElement, Part>();
  for (let i = elements.length - 1; i >= 0; i--) {
    // Text where the format has none would be gone without a trace.
    if (unreadParts(elements[i]!).some((child) => parts.get(child)!.tex !== "")) throw new Unwritable();
    const part = partOf(elements[i]!, parts);
    if (part.tex.length > maxTexLength || (part.depth ?? 0) > maxMathDepth) throw new Unwritable();
    parts.set(elements[i]!, part);
  }
  return parts.get(root)!;
}

function partOf(element: XmlElement, parts: ReadonlyMap<XmlElement, Part>): Part {
  const part = (name: string): Part => {
    const child = firstChild(element, name);
    return (child && parts.get(child)) ?? nothing;
  };
  const property = (name: string) => firstChild(firstChild(element, `${element.name}Pr`), `m:${name}`);
  const setting = (name: string) => property(name)?.attrs["m:val"];
  const isOn = (name: string) => property(name) !== undefined && !/^(?:0|off|false)$/.test(setting(name) ?? "");
  const structure = (tex: string, of: readonly Part[], more: Partial<Part> = {}): Part => ({ tex, isOne: true, isTall: true, isAligned: of.some(({ isAligned }) => isAligned), depth: 1 + Math.max(0, ...of.map(({ depth }) => depth ?? 0)), ...more });
  const inside = part("m:e");
  switch (element.name) {
    case "m:t":
    case "w:t":
    case "w:delText":
    case "w:sym":
    case "w:noBreakHyphen":
    case "w:tab":
    case "w:ptab":
    case "w:br":
    case "w:cr":
      return runPart(shownText(element), undefined);
    case "m:r":
    case "w:r":
      return partOfRun(element);
    case "m:f": {
      const [over, under] = [part("m:num"), part("m:den")];
      const type = setting("type");
      // A slanted one, "skw", sets its parts apart by height, which a / doesn't.
      if (type === "lin") return structure(`${asOne(over)}/${asOne(under)}`, [over, under], { isOne: false, isTall: over.isTall || under.isTall });
      if (type === "noBar") return structure(`\\substack{${over.tex}\\\\${asRow(under.tex)}}`, [over, under], { stacked: [over.tex, under.tex] });
      return structure(`\\frac{${over.tex}}{${under.tex}}`, [over, under]);
    }
    case "m:rad": {
      const degree = part("m:deg");
      return structure(rootTex(isOn("degHide") ? "" : degree.tex, inside.tex), [degree, inside]);
    }
    case "m:sSub":
    case "m:sSup":
    case "m:sSubSup": {
      const [below, above] = [part("m:sub"), part("m:sup")];
      return structure(asOne(inside) + scriptTex("_", below) + raisedTex(above), [inside, below, above], { isOne: false, isTall: inside.isTall || below.isTall || above.isTall, isRaised: above.tex !== "" });
    }
    case "m:sPre": {
      const [below, above] = [part("m:sub"), part("m:sup")];
      return structure(`{}${scriptTex("_", below)}${scriptTex("^", above)}${asOne(inside)}`, [inside, below, above], { isOne: false });
    }
    case "m:nary": {
      const sign = setting("chr") ?? "∫";
      const command = commandOf(sign) ?? sign;
      const [below, above] = [isOn("subHide") ? nothing : part("m:sub"), isOn("supHide") ? nothing : part("m:sup")];
      const limits = setting("limLoc") === "undOvr" && !limitCommands.has(command) && (below.tex || above.tex) ? "\\limits" : "";
      const operator = { tex: command + limits + scriptTex("_", below) + scriptTex("^", above), isRaised: above.tex !== "" };
      const { tex, isRaised } = joined([operator, inside]);
      return structure(tex, [below, above, inside], { isOne: false, isRaised });
    }
    case "m:limLow":
    case "m:limUpp": {
      const isBelow = element.name === "m:limLow";
      const limit = part("m:lim");
      const of = [inside, limit];
      // An arrow takes one text on each side.
      if (inside.arrow && !(isBelow && inside.arrow.below)) {
        const { command, below } = inside.arrow;
        return isBelow ? structure(arrowTex(command, limit.tex, ""), of, { arrow: { command, below: limit.tex } }) : structure(arrowTex(command, below, limit.tex), of);
      }
      const [sign, other] = isBelow ? (["_", "^"] as const) : (["^", "_"] as const);
      const base = nameWithLimits(inside, sign);
      if (base) return structure(base + scriptTex(sign, limit), of, { isOne: false, takesLimits: inside.takesLimits === sign ? undefined : other, isRaised: !isBelow });
      return structure(`\\${isBelow ? "under" : "over"}set{${limit.tex}}{${inside.tex}}`, of);
    }
    case "m:func": {
      const name = part("m:fName");
      const own = functionCommands.get(name.tex) ?? name.tex.replace(/^\\(?:mathrm|text)(?=\{[A-Za-z ]+\}$)/, "\\operatorname");
      const { tex, isRaised } = joined([{ ...name, tex: own }, inside]);
      return structure(tex, [name, inside], { isOne: false, isTall: name.isTall || inside.isTall, isRaised });
    }
    case "m:d":
      return fencedPart(childElements(element, "m:e").map((each) => parts.get(each)!), setting("begChr") ?? "(", setting("endChr") ?? ")", setting("sepChr") ?? "|", structure);
    case "m:eqArr": {
      const lines = childElements(element, "m:e").map((each) => parts.get(each)!);
      const rows = rowsTex(lines.map(({ tex }) => tex.replaceAll(alignmentMark, "&")));
      const name = lines.some(({ isAligned }) => isAligned) ? "aligned" : "gathered";
      return structure(`\\begin{${name}}${rows}\\end{${name}}`, lines, { isAligned: false, grid: { rows, columns: "" } });
    }
    case "m:m": {
      const cells: Part[] = [];
      const lines = childElements(element, "m:mr").map((row) => childElements(row, "m:e").map((each) => {
        const cell = parts.get(each)!;
        cells.push(cell);
        return cell.tex;
      }).join(" & "));
      if (cells.length > maxTexLength) throw new Unwritable();
      const rows = rowsTex(lines);
      const columns = columnsOf(property("mcs")) || "c";
      const name = /[lr]/.test(columns) ? "array" : "matrix";
      return structure(`\\begin{${name}}${name === "array" ? `{${columns}}` : ""}${rows}\\end{${name}}`, cells, { grid: { rows, columns } });
    }
    case "m:acc": {
      const mark = setting("chr") ?? "\u0302";
      const [narrow, wide] = accents.get(mark) ?? [];
      return structure(narrow ? `\\${(!inside.isOne && wide) || narrow}{${inside.tex}}` : `\\overset{${runPart(mark, undefined).tex}}{${inside.tex}}`, [inside], { isTall: inside.isTall });
    }
    case "m:bar":
      return structure(`\\${setting("pos") === "top" ? "over" : "under"}line{${inside.tex}}`, [inside], { isTall: inside.isTall });
    case "m:groupChr": {
      const sign = setting("chr") ?? "⏟";
      const isAbove = setting("pos") === "top";
      if (sign === (isAbove ? "⏞" : "⏟")) return structure(`\\${isAbove ? "over" : "under"}brace{${inside.tex}}`, [inside], { takesLimits: "_^" });
      const command = arrowOf(sign);
      if (command) return structure(isAbove ? arrowTex(command, inside.tex, "") : arrowTex(command, "", inside.tex), [inside]);
      return structure(`\\${isAbove ? "over" : "under"}set{${runPart(sign, undefined).tex}}{${inside.tex}}`, [inside]);
    }
    case "m:borderBox": {
      const [hasTop, hasBottom, hasLeft, hasRight] = [!isOn("hideTop"), !isOn("hideBot"), !isOn("hideLeft"), !isOn("hideRight")];
      if (hasTop && hasBottom && hasLeft && hasRight) return structure(`\\boxed{${inside.tex}}`, [inside]);
      // With some of its sides, only a line above or below can be drawn. One with none crosses out what is in it.
      if (hasLeft || hasRight || hasTop === hasBottom) return inside;
      return structure(`\\${hasTop ? "over" : "under"}line{${inside.tex}}`, [inside], { isTall: inside.isTall });
    }
    case "m:phant":
      return property("show") && !isOn("show") ? structure(`\\phantom{${inside.tex}}`, [inside]) : inside;
    default:
      return joined(childElements(element).map((child) => parts.get(child)!));
  }
}

/** What starts a row, kept from being read as the space or star that can follow `\\`. */
const asRow = (tex: string): string => (/^[[*]/.test(tex) ? `{}${tex}` : tex);
const rowsTex = (rows: readonly string[]): string => ` ${rows.map(asRow).join(" \\\\ ")} `;
const asOne = ({ tex, isOne }: Part): string => (isOne ? tex : `{${tex}}`);
/** What a command such as `\sqrt` takes in brackets; "" for nothing. */
const optionTex = (tex: string): string => tex && `[${tex.includes("]") ? `{${tex}}` : tex}]`;
const rootTex = (degree: string, inside: string): string => `\\sqrt${optionTex(degree)}{${inside}}`;
const scriptTex = (sign: "_" | "^", { tex }: Part): string => (tex === "" ? "" : `${sign}${/^[A-Za-z0-9]$/.test(tex) ? tex : `{${tex}}`}`);
const arrowTex = (command: string, below: string, above: string): string => `\\x${command}${optionTex(below)}{${above}}`;
const arrowOf = (sign: string): string | undefined => (sign === "→" ? "rightarrow" : sign === "←" ? "leftarrow" : undefined);

/** Without the spaces around it, except that of a "\\ " at the end. */
const trimmed = (tex: string): string => tex.trim() + (/\\\s$/.test(tex) ? " " : "");

/** A power; primes go before it, as they are typed. */
function raisedTex(above: Part): string {
  const primes = /^'+/.exec(above.tex)?.[0] ?? "";
  return primes + scriptTex("^", { tex: trimmed(above.tex.slice(primes.length)) });
}

/** The name of a part whose scripts go below and above it, or undefined for one that has them beside it. */
function nameWithLimits({ tex, takesLimits }: Part, sign: "_" | "^"): string | undefined {
  if (takesLimits?.includes(sign)) return tex;
  const known = functionCommands.get(tex);
  if (known) return known + (limitCommands.has(known) ? "" : "\\limits");
  return /^\\(?:mathrm|text)\{[A-Za-z ]+\}$/.test(tex) ? tex.replace(/^\\(?:mathrm|text)/, "\\operatorname*") : undefined;
}

/** One part after another. */
function joined(parts: readonly Part[]): Part {
  const written: Part[] = [];
  let hasSpace = false;
  let hasSpaceBefore = false;
  for (const part of parts) {
    if (part.tex === "") {
      hasSpace ||= part.hasSpaceBefore === true;
      continue;
    }
    const isAfterSpace = hasSpace || part.hasSpaceBefore === true;
    if (written.length === 0) hasSpaceBefore = isAfterSpace;
    written.push(isAfterSpace === (part.hasSpaceBefore === true) ? part : { ...part, hasSpaceBefore: isAfterSpace });
    hasSpace = part.hasSpaceAfter === true;
  }
  if (written.length === 0) return hasSpace ? typedSpace : nothing;
  if (written.length === 1) return hasSpace === (written[0]!.hasSpaceAfter === true) ? written[0]! : { ...written[0]!, hasSpaceAfter: hasSpace };
  if (written.length > maxTexLength) throw new Unwritable();
  const pieces: string[] = [];
  let before = nothing;
  let [isTall, isAligned, depth] = [false, false, 0];
  for (const part of written) {
    isTall ||= part.isTall === true;
    isAligned ||= part.isAligned === true;
    depth = Math.max(depth, part.depth ?? 0);
    if (before.tex !== "" && (part.hasSpaceBefore || before.hasSpaceAfter) && (before.endsInWord || part.startsInWord)) pieces.push("\\ ");
    else if (before.isRaised && part.tex.startsWith("'")) pieces.push("{}");
    // A command ends at the first character that is no letter. One character is none, and has no script.
    else if (before.tex.length > 1 && /^[A-Za-z]/.test(part.tex) && /\\[A-Za-z]+$/.test(before.tex.slice(-30))) pieces.push(" ");
    // "^n i" for whoever reads the TeX, not "^ni".
    else if (before.tex.length > 1 && /[_^][A-Za-z0-9]$/.test(before.tex.slice(-2)) && /^[A-Za-z0-9\\]/.test(part.tex)) pieces.push(" ");
    pieces.push(part.tex);
    before = part;
  }
  return { tex: pieces.join(""), isTall, isAligned, isRaised: before.isRaised, startsInWord: written[0]!.startsInWord, endsInWord: before.endsInWord, hasSpaceBefore, hasSpaceAfter: hasSpace, depth };
}

/** A run: its text in the letters its properties ask for. */
function partOfRun(run: XmlElement): Part {
  const text = childElements(run).map(shownText).join("");
  // Characters a font gives a meaning of its own; the text keeps them.
  if (/[\ue000-\uf8ff]/.test(text)) throw new Unwritable();
  const properties = firstChild(run, "m:rPr");
  const valueOf = (name: string) => firstChild(properties, name)?.attrs["m:val"];
  const isWords = firstChild(properties, "m:nor") !== undefined && !/^(?:0|off|false)$/.test(valueOf("m:nor") ?? "");
  const shape = isWords ? "upright" : (scripts.get(valueOf("m:scr")) ?? styles.get(valueOf("m:sty")));
  const command = shape === "upright" ? functionCommands.get(text.trim().replace(/\s+/g, " ")) : undefined;
  if (command) return { tex: command, isOne: true, takesLimits: limitCommands.has(command) ? "_^" : undefined };
  if (isWords && /\S/.test(text)) return { tex: `\\text{${wordsTex(text)}}`, isOne: true, startsInWord: /^\p{L}{2}/u.test(text), endsInWord: /\p{L}{2}$/u.test(text) };
  return runPart(text, shape, firstChild(properties, "m:lit") !== undefined);
}

function wordsTex(text: string): string {
  if (text.includes("\\")) throw new Unwritable();
  return text.replace(/\s/g, " ").replace(/[{}$%&#_]/g, "\\$&");
}

function runPart(text: string, shape: LetterShape | undefined, isLiteral = false): Part {
  if (text.length > maxTexLength) throw new Unwritable();
  const parts: Part[] = [];
  const characters = [...text];
  /** The letters read last, when more of the same shape can join them. */
  let letters: { readonly shape: LetterShape; readonly parts: Part[] } | null = null;
  const endLetters = (): void => {
    if (!letters) return;
    const word = joined(letters.parts).tex;
    const command = letters.shape === "upright" ? functionCommands.get(word) : undefined;
    const isWord = command === undefined && letters.shape === "upright" && word.length > 1;
    parts.push({ startsInWord: isWord, endsInWord: isWord, tex: command ?? `\\${shapeCommands.get(letters.shape)}{${word}}`, isOne: true, takesLimits: command !== undefined && limitCommands.has(command) ? "_^" : undefined });
    letters = null;
  };
  /** The plain letters that follow, all at once. */
  const lettersFrom = (start: number): string => {
    let end = start;
    while (end < characters.length && /[A-Za-z]/.test(characters[end]!)) end++;
    return characters.slice(start, end).join("");
  };
  for (let i = 0; i < characters.length; i++) {
    let character = characters[i]!;
    let own = shape;
    if (/[\u{1d400}-\u{1d7ff}\u2100-\u214f]/u.test(character)) {
      const plain = commandOf(character) ? undefined : plainLetterOf(character);
      if (plain) [character, own] = plain;
      // Slanted Greek and the like, which TeX draws from the plain letter.
      else if (character > "\u{1d400}") character = character.normalize("NFKC");
    }
    const isShaped = own && own !== "italic" && (own === "upright" ? /[A-Za-z]/ : /[A-Za-z0-9\u0391-\u03f5]/).test(character);
    if (isShaped) {
      // A letter such as ℝ has its shape for itself.
      const more = character === characters[i] && /[A-Za-z]/.test(character) ? lettersFrom(i + 1) : "";
      const next = { tex: more ? character + more : (commandOf(character) ?? character) };
      i += more.length;
      if (letters && letters.shape !== own) endLetters();
      if (letters) letters.parts.push(next);
      else letters = { shape: own!, parts: [next] };
      continue;
    }
    endLetters();
    if (/[A-Za-z]/.test(character)) {
      // Not the last one before a stroke, which goes through it.
      let more = lettersFrom(i + 1);
      if (characters[i + 1 + more.length] === "\u0338") more = more.slice(0, -1);
      if (more !== "") {
        parts.push({ tex: character + more });
        i += more.length;
        continue;
      }
    }
    if (/[0-9]/.test(character)) {
      let number = character;
      while (/[0-9]/.test(characters[i + 1] ?? "") || (characters[i + 1] === "." && !number.includes(".") && /[0-9]/.test(characters[i + 2] ?? ""))) number += characters[++i];
      parts.push({ tex: number, isOne: true });
      continue;
    }
    const isStruck = characters[i + 1] === "\u0338";
    if (isStruck) i++;
    const part = characterPart(character, isLiteral);
    parts.push(isStruck ? { tex: joined([{ tex: "\\not" }, part]).tex, isOne: false } : part);
  }
  endLetters();
  return joined(parts);
}

/** The parts of the commonest characters, which don't change: most of an equation is made of them. */
const plainParts = new Map<string, Part>();

function characterPart(character: string, isLiteral: boolean): Part {
  if (character > "\u007f" || character === "&") return newCharacterPart(character, isLiteral);
  let part = plainParts.get(character);
  if (!part) plainParts.set(character, (part = newCharacterPart(character, isLiteral)));
  return part;
}

function newCharacterPart(character: string, isLiteral: boolean): Part {
  if (character === "&") return isLiteral ? { tex: "\\&", isOne: true } : { tex: alignmentMark, isAligned: true };
  // Word's marks for a product or a function's argument are not seen.
  if (/[\u200b\u2061-\u2064\ufeff]/.test(character)) return nothing;
  const space = spaces.get(character);
  if (space || /\s/.test(character)) return space ? { tex: space } : typedSpace;
  if (/[$%#_]/.test(character)) return { tex: `\\${character}`, isOne: true };
  if (/[\^\u02c6]/.test(character)) return { tex: "\\text{^}", isOne: true };
  const command = commandOf(character);
  const arrow = arrowOf(character);
  // A prime goes on what is before it, so it takes scripts of its own only in braces.
  return { tex: command ?? character, isOne: !command?.startsWith("'"), ...(command && limitCommands.has(command) ? { takesLimits: "_^" as const } : {}), ...(arrow ? { arrow: { command: arrow, below: "" } } : {}) };
}

/** How the columns of a matrix are aligned, as `lcr`. */
function columnsOf(groups: XmlElement | undefined): string {
  let columns = "";
  for (const group of groups ? childElements(groups, "m:mc") : []) {
    const properties = firstChild(group, "m:mcPr");
    const align = firstChild(properties, "m:mcJc")?.attrs["m:val"];
    const count = Number(firstChild(properties, "m:count")?.attrs["m:val"] ?? 1);
    if (!(count >= 1 && columns.length + count <= 200)) throw new Unwritable();
    columns += (align === "left" ? "l" : align === "right" ? "r" : "c").repeat(count);
  }
  return columns;
}

function fencedPart(insides: readonly Part[], open: string, close: string, separator: string, structure: (tex: string, of: readonly Part[], more?: Partial<Part>) => Part): Part {
  const [first] = insides;
  if (insides.length === 1 && first) {
    const { grid, stacked } = first;
    const matrix = grid && /^c+$/.test(grid.columns) ? matrices.get(open + close) : grid && open === "{" && close === "" && /^l*$/.test(grid.columns) ? "cases" : undefined;
    if (matrix) return structure(`\\begin{${matrix}}${grid!.rows}\\end{${matrix}}`, insides);
    if (stacked && open === "(" && close === ")") return structure(`\\binom{${stacked[0]}}{${stacked[1]}}`, insides);
  }
  const inner = insides.map(({ tex }) => tex);
  const isTall = insides.some((each) => each.isTall);
  const [from, to] = [fenceTex(open), fenceTex(close)];
  if (!isTall && open && close && separator.length === 1) return structure(joined([{ tex: from }, ...insides.flatMap((each, i) => (i > 0 ? [{ tex: fenceTex(separator, true) }, each] : [each])), { tex: to }]).tex, insides, { isTall });
  const between = separator === "" || /^[|‖∣]$/.test(separator) ? `\\middle${fenceTex(separator)}` : runPart(separator, undefined).tex;
  return structure(joined([{ tex: `\\left${from}` }, ...inner.flatMap((tex, i) => (i > 0 ? [{ tex: between }, { tex }] : [{ tex }])), { tex: `\\right${to}` }]).tex, insides);
}

/** A bracket after `\left` and the like; "" is one that isn't drawn. `isAnySign` for a sign between two parts. */
function fenceTex(sign: string, isAnySign = false): string {
  if (sign === "") return ".";
  if (sign === "∣") return "|";
  if (/^[()[\]|/]$/.test(sign)) return sign;
  if (isAnySign) return runPart(sign, undefined).tex;
  const command = [...sign].length === 1 ? commandOf(sign) : undefined;
  if (!command) throw new Unwritable();
  return command;
}
