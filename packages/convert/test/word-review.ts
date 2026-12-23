// What Word does with tracked changes, for tests: accepts or rejects every one in a .docx file, from the meaning that
// ECMA-376 part 1, §17.13.5 gives each element. A paragraph whose mark goes joins the next one, which keeps its own mark.
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { el, escapeText, parseXml, type XmlElement } from "../src/xml.ts";
import { wordNamespaces } from "./kit.ts";

type Node = XmlElement | string;
const isElement = (node: Node): node is XmlElement => typeof node !== "string";
const child = (element: XmlElement | undefined, name: string) => element?.children.filter(isElement).find((node) => node.name === name);

export function resolvedInWord(file: Uint8Array, isAccepting: boolean): Uint8Array {
  const files = unzipSync(file);
  const root = parseXml(strFromU8(files["word/document.xml"]!));
  const kept = isAccepting ? ["w:ins", "w:moveTo"] : ["w:del", "w:moveFrom"];
  const gone = isAccepting ? ["w:del", "w:moveFrom"] : ["w:ins", "w:moveTo"];

  const isGoing = (props: XmlElement | undefined) => props?.children.some((node) => isElement(node) && gone.includes(node.name)) === true;
  const inline = (nodes: readonly Node[]): Node[] =>
    nodes.flatMap((node): Node[] => {
      if (!isElement(node)) return [node];
      if (gone.includes(node.name) || /^w:move(From|To)Range/.test(node.name)) return [];
      if (kept.includes(node.name)) return inline(node.children);
      if (node.name === "w:pPr") return [paragraphProps(node)];
      return [{ ...node, name: node.name === "w:delText" ? "w:t" : node.name, children: inline(node.children) }];
    });
  const paragraphProps = (pPr: XmlElement): XmlElement => {
    const before = child(child(pPr, "w:pPrChange"), "w:pPr");
    if (before && !isAccepting) return before;
    return { ...pPr, children: pPr.children.filter((node) => isElement(node) && node.name !== "w:pPrChange" && node.name !== "w:rPr") };
  };

  const withoutChanges = (trPr: XmlElement): XmlElement => ({ ...trPr, children: trPr.children.filter((node) => !isElement(node) || !/^w:(ins|del)$/.test(node.name)) });

  /** Paragraphs of one story, through content controls; `open` is the paragraph whose mark went, waiting for the next. */
  const story = (nodes: readonly Node[]): XmlElement[] => {
    let open: Node[] | null = null;
    const walk = (list: readonly Node[]): XmlElement[] =>
      list.filter(isElement).flatMap((node): XmlElement[] => {
        if (node.name === "w:p") {
          const pPr = child(node, "w:pPr");
          const runs = inline(node.children.filter((item) => item !== pPr));
          const content: Node[] = [...(open ?? []), ...runs];
          if (isGoing(child(pPr, "w:rPr"))) {
            open = content;
            return [];
          }
          open = null;
          return [{ ...node, children: [...(pPr ? [paragraphProps(pPr)] : []), ...content] }];
        }
        if (node.name === "w:sdt") {
          const content = child(node, "w:sdtContent")!;
          return [{ ...node, children: node.children.map((item) => (item === content ? { ...content, children: walk(content.children) } : item)) }];
        }
        if (node.name === "w:tbl") {
          const rows = node.children.filter(isElement).filter((row) => row.name !== "w:tr" || !isGoing(child(row, "w:trPr")));
          // A paragraph can't join one on the other side of a table.
          const waiting: XmlElement[] = open && open.length > 0 ? [{ name: "w:p", attrs: {}, children: open }] : [];
          open = null;
          if (!rows.some((row) => row.name === "w:tr")) return waiting;
          return [...waiting, { ...node, children: rows.map((row) => (row.name === "w:tr" ? { ...row, children: row.children.map((item) => (isElement(item) && item.name === "w:trPr" ? withoutChanges(item) : cell(item))) } : row)) }];
        }
        return /^w:move(From|To)Range/.test(node.name) ? [] : [node];
      });
    const result = walk(nodes);
    // The last mark of a story can't go: what is left of its paragraph stays, as an empty one when nothing is.
    const rest: Node[] | null = open;
    if (rest) {
      const end = result.at(-1)?.name === "w:sectPr" ? result.length - 1 : result.length;
      result.splice(end, 0, { name: "w:p", attrs: {}, children: rest });
    }
    return result;
  };
  const cell = (node: Node): Node => (isElement(node) && node.name === "w:tc" ? { ...node, children: story(node.children) } : node);

  const body = child(root, "w:body")!;
  const resolved = root.children.map((node) => (node === body ? { ...body, children: story(body.children) } : node));
  files["word/document.xml"] = strToU8(`<w:document ${wordNamespaces} xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">${resolved.map(written).join("")}</w:document>`);
  return zipSync(files);
}

const written = (node: Node): string => (isElement(node) ? el(node.name, node.attrs, node.children.map(written).join("")) : escapeText(node));

/** Children of `w:pPr` and `w:rPr` in the order the schema wants (CT_PPr and CT_ParaRPr), those we write. */
const orders: Readonly<Record<string, readonly string[]>> = {
  "w:pPr": ["w:pStyle", "w:keepNext", "w:numPr", "w:pBdr", "w:ind", "w:jc", "w:rPr", "w:sectPr", "w:pPrChange"],
  "w:rPr": ["w:ins", "w:del", "w:moveFrom", "w:moveTo", "w:rStyle", "w:rFonts", "w:b", "w:i", "w:strike", "w:highlight", "w:u", "w:shd", "w:vertAlign"],
  "w:trPr": ["w:tblHeader", "w:ins", "w:del"],
};

/** What breaks the structure rules of WordprocessingML in a file's tracked changes; empty when nothing does. */
export function trackedChangeProblems(file: Uint8Array): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const ranges = new Map<string, string>();
  const names: Record<string, string[]> = { "w:moveFromRangeStart": [], "w:moveToRangeStart": [] };
  const visit = (element: XmlElement, parent: XmlElement | undefined, isDeleted: boolean): void => {
    const { name, attrs } = element;
    const order = orders[name];
    if (order) {
      const at = element.children.filter(isElement).map((node) => order.indexOf(node.name));
      if (at.includes(-1) || at.some((index, position) => position > 0 && index <= at[position - 1]!)) problems.push(`children of ${name}: ${element.children.filter(isElement).map((node) => node.name).join(" ")}`);
    }
    if (/^w:(ins|del|moveFrom|moveTo|pPrChange|move(From|To)RangeStart|bookmarkStart|commentRangeStart)$/.test(name)) {
      if (attrs["w:id"] === undefined || ids.has(attrs["w:id"])) problems.push(`${name} id ${attrs["w:id"]}`);
      ids.add(attrs["w:id"]!);
      if (!/^w:(bookmark|comment)/.test(name) && !attrs["w:author"]) problems.push(`${name} has no author`);
    }
    if (/^w:move(From|To)RangeStart$/.test(name)) {
      ranges.set(attrs["w:id"]!, name.replace("Start", ""));
      names[name]!.push(attrs["w:name"]!);
      if (!attrs["w:date"]) problems.push(`${name} has no date`);
    }
    if (/^w:move(From|To)RangeEnd$/.test(name) && (ranges.get(attrs["w:id"]!) !== name.replace("End", "") || !ranges.delete(attrs["w:id"]!))) problems.push(`${name} without a start`);
    if (name === "w:pPrChange" && (element.children.length !== 1 || (element.children[0] as XmlElement).name !== "w:pPr")) problems.push("w:pPrChange without w:pPr");
    if (name === "w:t" && isDeleted) problems.push("w:t in w:del");
    if (name === "w:delText" && !isDeleted) problems.push("w:delText outside w:del");
    if (name === "w:tc" && (element.children.at(-1) as XmlElement | undefined)?.name !== "w:p" && (element.children.at(-1) as XmlElement | undefined)?.name !== "w:sdt") problems.push("w:tc does not end in a paragraph");
    if (name === "w:p" && !["w:body", "w:tc", "w:sdtContent"].includes(parent!.name)) problems.push(`w:p in ${parent!.name}`);
    for (const node of element.children) if (isElement(node)) visit(node, element, isDeleted || name === "w:del");
  };
  visit(parseXml(strFromU8(unzipSync(file)["word/document.xml"]!)), undefined, false);
  if (ranges.size > 0) problems.push("a move range without an end");
  if (names["w:moveFromRangeStart"]!.sort().join() !== names["w:moveToRangeStart"]!.sort().join()) problems.push("a move with one place");
  return problems;
}
