// Word equations (OMML) as one line of text, since a document has no equation block: a fraction reads as (a + b)/c, a
// power as x^2, an index as x_1, a limit as lim_(n→0), a root as √(x) and the rows of an array as x=1; y=2.
import { childElements, firstChild, type XmlElement } from "../xml.ts";

/** Text of an equation, or what one tracked change is around. */
export type EquationPiece = { readonly text: string } | { readonly change: XmlElement; readonly pieces: readonly EquationPiece[] };

const nothing: XmlElement = { name: "", attrs: {}, children: [] };

interface PartNames {
  readonly one?: readonly string[];
  readonly more?: string;
}

/** The parts each structure has; `more` for one it has any number of. All that an element not named here holds is read. */
const partNames = new Map<string, PartNames>([
  ["m:f", { one: ["m:num", "m:den"] }],
  ["m:rad", { one: ["m:deg", "m:e"] }],
  ...["m:sSub", "m:sSup", "m:sSubSup", "m:nary"].map((name) => [name, { one: ["m:e", "m:sub", "m:sup"] }] as const),
  ...["m:limLow", "m:limUpp"].map((name) => [name, { one: ["m:e", "m:lim"] }] as const),
  ["m:func", { one: ["m:fName", "m:e"] }],
  ...["m:d", "m:eqArr"].map((name) => [name, { more: "m:e" }] as const),
  ["m:m", { more: "m:mr" }],
]);
/** Those that only TeX has a form for. */
const partNamesInTex = new Map<string, PartNames>([
  ["m:sPre", { one: ["m:e", "m:sub", "m:sup"] }],
  ...["m:acc", "m:bar", "m:groupChr", "m:borderBox", "m:phant"].map((name) => [name, { one: ["m:e"] }] as const),
]);

/** What a structure holds besides its parts: properties, and in a file that breaks the format perhaps text. */
export function unreadParts(element: XmlElement): XmlElement[] {
  const names: PartNames | undefined = partNames.get(element.name) ?? partNamesInTex.get(element.name);
  if (!names) return [];
  const seen = new Set<string>();
  const unread: XmlElement[] = [];
  for (const child of childrenOf(element)) {
    if (child.name === "m:mr" && names.more === "m:mr") unread.push(...childrenOf(child).filter(({ name }) => name !== "m:e"));
    else if (child.name !== names.more && (!names.one?.includes(child.name) || seen.has(child.name))) unread.push(child);
    seen.add(child.name);
  }
  return unread;
}

/**
 * The text of an `m:oMath` or `m:oMathPara`, in one piece where nothing is tracked in it. Recurses as deep as the
 * file's elements nest, which the XML parser caps.
 */
export function equationPieces(element: XmlElement): EquationPiece[] {
  const pieces = structurePieces(element);
  // Text where the format has none goes after the rest, so none is lost.
  const unread = partNames.has(element.name) ? unreadParts(element) : [];
  return unread.length > 0 ? joined([pieces, ...unread.map(equationPieces)]) : pieces;
}

function structurePieces(element: XmlElement): EquationPiece[] {
  // The signs of a structure, such as a fraction's line, are tracked in its properties.
  const own = trackedSigns(element);
  const sign = (text: string): EquationPiece[] => (text === "" ? [] : own ? [{ change: own, pieces: [{ text }] }] : [{ text }]);
  const part = (name: string) => equationPieces(firstChild(element, name) ?? nothing);
  const parts = (parent: XmlElement, name: string) => childElements(parent, name).map(equationPieces);
  const chosen = (props: string, name: string) => firstChild(firstChild(element, props), name)?.attrs["m:val"];
  const grouped = (pieces: EquationPiece[]) => (isOneTerm(pieces) ? pieces : joined([sign("("), pieces, sign(")")]));
  const index = (mark: "_" | "^", pieces: EquationPiece[]) => (pieces.length > 0 ? joined([sign(mark), grouped(pieces)]) : []);
  const list = (items: EquationPiece[][], separator: string) => joined(items.flatMap((item, at) => (at > 0 ? [sign(separator), item] : [item])));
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
      return sign(shownText(element));
    case "w:ins":
    case "w:del":
    case "w:moveFrom":
    case "w:moveTo": {
      const pieces = joined(childrenOf(element).map(equationPieces));
      return pieces.length > 0 ? [{ change: element, pieces }] : [];
    }
    case "m:f":
      return joined([grouped(part("m:num")), sign("/"), grouped(part("m:den"))]);
    case "m:sSup":
    case "m:sSub":
    case "m:sSubSup":
      return joined([part("m:e"), index("_", part("m:sub")), index("^", part("m:sup"))]);
    case "m:limLow":
      return joined([part("m:e"), index("_", part("m:lim"))]);
    case "m:limUpp":
      return joined([part("m:e"), index("^", part("m:lim"))]);
    case "m:rad":
      return joined([part("m:deg"), sign("√("), part("m:e"), sign(")")]);
    case "m:nary":
      return joined([sign(chosen("m:naryPr", "m:chr") ?? "∫"), index("_", part("m:sub")), index("^", part("m:sup")), sign(" "), part("m:e")]);
    case "m:d":
      return joined([sign(chosen("m:dPr", "m:begChr") ?? "("), list(parts(element, "m:e"), chosen("m:dPr", "m:sepChr") ?? "|"), sign(chosen("m:dPr", "m:endChr") ?? ")")]);
    case "m:func":
      return joined([part("m:fName"), sign(" "), part("m:e")]);
    case "m:eqArr":
      return list(parts(element, "m:e"), "; ");
    case "m:m":
      return joined([sign("["), list(childElements(element, "m:mr").map((row) => list(parts(row, "m:e"), ", ")), "; "), sign("]")]);
    default:
      return joined(childrenOf(element).map(equationPieces));
  }
}

/** What an element of a run shows as text: "" for one that shows none. */
export function shownText(element: XmlElement): string {
  switch (element.name) {
    case "m:t":
    case "w:t":
    case "w:delText":
      return element.children.filter((node): node is string => typeof node === "string").join("");
    case "w:sym": {
      const code = parseInt(element.attrs["w:char"] ?? "", 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : "";
    }
    case "w:noBreakHyphen":
      return "-";
    case "w:tab":
    case "w:ptab":
    case "w:br":
    case "w:cr":
      return " ";
    default:
      return "";
  }
}

const childrenOf = (element: XmlElement) => element.children.filter((node): node is XmlElement => typeof node !== "string");

/** The change in the properties of a structure, `m:fPr` for `m:f`: whether its signs are new, or go. */
function trackedSigns(element: XmlElement): XmlElement | undefined {
  if (!element.name.startsWith("m:")) return undefined;
  const control = firstChild(firstChild(element, `${element.name}Pr`), "m:ctrlPr");
  return firstChild(control, "w:ins") ?? firstChild(control, "w:del");
}

/** The pieces one after another; neighbouring text is one piece, and so is what one change is around. */
function joined(lists: readonly (readonly EquationPiece[])[]): EquationPiece[] {
  const pieces: EquationPiece[] = [];
  for (const list of lists) {
    for (const piece of list) {
      const last = pieces.at(-1);
      if (last && "text" in last && "text" in piece) pieces[pieces.length - 1] = { text: last.text + piece.text };
      else if (last && "change" in last && "change" in piece && last.change === piece.change) pieces[pieces.length - 1] = { change: last.change, pieces: joined([last.pieces, piece.pieces]) };
      else pieces.push(piece);
    }
  }
  return pieces;
}

/** Whether the text needs no brackets: one character, or only letters, digits and points. */
function isOneTerm(pieces: readonly EquationPiece[]): boolean {
  let text = "";
  const read = (piece: EquationPiece): void => ("text" in piece ? void (text += piece.text) : piece.pieces.forEach(read));
  pieces.forEach(read);
  return /^(?:[\p{L}\p{N}.]*|.)$/su.test(text);
}
