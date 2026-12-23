// Word equations (OMML) as one line of text, since a document has no equation block: a fraction reads as (a + b)/c, a
// power as x^2, an index as x_1, a limit as lim_(n→0), a root as √(x) and the rows of an array as x=1; y=2.
import { childElements, firstChild, type XmlElement } from "../xml.ts";

/** Text of an equation, with the tracked changes it is in, the outermost first. */
export interface EquationPiece {
  readonly text: string;
  readonly changes: readonly XmlElement[];
}

/**
 * The text of an `m:oMath` or `m:oMathPara`, in one piece where nothing is tracked in it. Recurses as deep as the
 * file's elements nest, which the XML parser caps.
 */
export function equationPieces(element: XmlElement): EquationPiece[] {
  return read(element, untracked);
}

const untracked: readonly XmlElement[] = [];
const nothing: XmlElement = { name: "", attrs: {}, children: [] };

function read(element: XmlElement, around: readonly XmlElement[]): EquationPiece[] {
  // The signs of a structure, such as a fraction's line, are tracked in its properties.
  const own = trackedSigns(element);
  const changes = own ? [...around, own] : around;
  const sign = (text: string): EquationPiece[] => (text ? [{ text, changes }] : []);
  const part = (name: string) => read(firstChild(element, name) ?? nothing, around);
  const parts = (parent: XmlElement, name: string) => childElements(parent, name).map((child) => read(child, around));
  const chosen = (props: string, name: string) => firstChild(firstChild(element, props), name)?.attrs["m:val"];
  const grouped = (pieces: EquationPiece[]) => (isOneTerm(pieces) ? pieces : joined(sign("("), pieces, sign(")")));
  const index = (mark: "_" | "^", pieces: EquationPiece[]) => (pieces.length > 0 ? joined(sign(mark), grouped(pieces)) : []);
  const list = (items: EquationPiece[][], separator: string) => joined(...items.flatMap((item, at) => (at > 0 ? [sign(separator), item] : [item])));
  switch (element.name) {
    case "m:t":
    case "w:t":
    case "w:delText":
      return sign(element.children.filter((node): node is string => typeof node === "string").join(""));
    case "w:ins":
    case "w:del":
    case "w:moveFrom":
    case "w:moveTo": {
      const inside = [...around, element];
      return joined(...childrenOf(element).map((child) => read(child, inside)));
    }
    case "m:f":
      return joined(grouped(part("m:num")), sign("/"), grouped(part("m:den")));
    case "m:sSup":
    case "m:sSub":
    case "m:sSubSup":
      return joined(part("m:e"), index("_", part("m:sub")), index("^", part("m:sup")));
    case "m:limLow":
      return joined(part("m:e"), index("_", part("m:lim")));
    case "m:limUpp":
      return joined(part("m:e"), index("^", part("m:lim")));
    case "m:rad":
      return joined(part("m:deg"), sign("√("), part("m:e"), sign(")"));
    case "m:nary":
      return joined(sign(chosen("m:naryPr", "m:chr") ?? "∫"), index("_", part("m:sub")), index("^", part("m:sup")), sign(" "), part("m:e"));
    case "m:d":
      return joined(sign(chosen("m:dPr", "m:begChr") ?? "("), list(parts(element, "m:e"), chosen("m:dPr", "m:sepChr") ?? "|"), sign(chosen("m:dPr", "m:endChr") ?? ")"));
    case "m:func":
      return joined(part("m:fName"), sign(" "), part("m:e"));
    case "m:eqArr":
      return list(parts(element, "m:e"), "; ");
    case "m:m":
      return joined(sign("["), list(childElements(element, "m:mr").map((row) => list(parts(row, "m:e"), ", ")), "; "), sign("]"));
    default:
      return joined(...childrenOf(element).map((child) => read(child, around)));
  }
}

const childrenOf = (element: XmlElement) => element.children.filter((node): node is XmlElement => typeof node !== "string");

/** The change in the properties of a structure, `m:fPr` for `m:f`: whether its signs are new, or go. */
function trackedSigns(element: XmlElement): XmlElement | undefined {
  if (!element.name.startsWith("m:")) return undefined;
  const control = firstChild(firstChild(element, `${element.name}Pr`), "m:ctrlPr");
  return firstChild(control, "w:ins") ?? firstChild(control, "w:del");
}

/** The pieces one after another; neighbours in the same changes are one. */
function joined(...lists: readonly EquationPiece[][]): EquationPiece[] {
  const pieces: EquationPiece[] = [];
  for (const list of lists) {
    for (const piece of list) {
      const last = pieces.at(-1);
      if (last && isSame(last.changes, piece.changes)) pieces[pieces.length - 1] = { text: last.text + piece.text, changes: last.changes };
      else pieces.push(piece);
    }
  }
  return pieces;
}

const isSame = (a: readonly XmlElement[], b: readonly XmlElement[]) => a === b || (a.length === b.length && a.every((change, index) => change === b[index]));

const isOneTerm = (pieces: readonly EquationPiece[]) => /^(?:[\p{L}\p{N}.]*|.)$/su.test(pieces.map(({ text }) => text).join(""));
