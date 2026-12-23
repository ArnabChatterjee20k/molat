// Word equations (OMML) as one line of text, since a document has no equation block: a fraction reads as (a + b)/c, a
// power as x^2, an index as x_1 and a root as √(x).
import { childElements, firstChild, type XmlElement } from "../xml.ts";

/** The text of an `m:oMath`. Recurses as deep as the file's elements nest, which the XML parser caps. */
export function equationText(element: XmlElement): string {
  const part = (name: string) => equationText(firstChild(element, name) ?? nothing);
  const chosen = (props: string, name: string) => firstChild(firstChild(element, props), name)?.attrs["m:val"];
  const index = (sub: string, sup: string) => (sub ? `_${grouped(sub)}` : "") + (sup ? `^${grouped(sup)}` : "");
  switch (element.name) {
    case "m:t":
    case "w:t":
      return element.children.filter((node): node is string => typeof node === "string").join("");
    case "m:f":
      return `${grouped(part("m:num"))}/${grouped(part("m:den"))}`;
    case "m:sSup":
    case "m:sSub":
    case "m:sSubSup":
      return part("m:e") + index(part("m:sub"), part("m:sup"));
    case "m:rad":
      return `${part("m:deg")}√(${part("m:e")})`;
    case "m:nary":
      return `${chosen("m:naryPr", "m:chr") ?? "∫"}${index(part("m:sub"), part("m:sup"))} ${part("m:e")}`;
    case "m:d":
      return (chosen("m:dPr", "m:begChr") ?? "(") + childElements(element, "m:e").map(equationText).join(chosen("m:dPr", "m:sepChr") ?? "|") + (chosen("m:dPr", "m:endChr") ?? ")");
    case "m:func":
      return `${part("m:fName")} ${part("m:e")}`;
    case "m:m":
      return `[${childElements(element, "m:mr").map((row) => childElements(row, "m:e").map(equationText).join(", ")).join("; ")}]`;
    default:
      return element.children.map((node) => (typeof node === "string" ? "" : equationText(node))).join("");
  }
}

const nothing: XmlElement = { name: "", attrs: {}, children: [] };

const grouped = (text: string): string => ([...text].length > 1 && !/^[\p{L}\p{N}.]+$/u.test(text) ? `(${text})` : text);
