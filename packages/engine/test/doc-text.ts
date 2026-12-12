// A compact text form of documents for tests, e.g. `<h2>Ti|tle</h2><ul><li><p>a <b>b</b></p></li></ul>`.
// Blocks and marks are tags; `|` is a caret, `[` the anchor and `]` the head of a range.
import { defaultSchema, isTextRun } from "../src/index.ts";
import type { Attrs, Block, Doc, Inline, JsonValue, Mark, Point, Schema, Selection } from "../src/index.ts";

const blockAliases: Record<string, string> = {
  p: "paragraph",
  bq: "blockquote",
  ul: "bullet_list",
  ol: "ordered_list",
  li: "list_item",
  tl: "task_list",
  ti: "task_item",
  pre: "code_block",
  hr: "horizontal_rule",
  img: "image",
};
const markAliases: Record<string, string> = { b: "bold", i: "italic", u: "underline", s: "strike", a: "link", mark: "highlight", sub: "subscript", sup: "superscript" };
const atomAliases: Record<string, string> = { br: "hard_break" };
const reverse = (aliases: Record<string, string>) => Object.fromEntries(Object.entries(aliases).map(([alias, name]) => [name, alias]));
const blockTags = reverse(blockAliases);
const markTags = reverse(markAliases);
const atomTags = reverse(atomAliases);

interface Parsed {
  doc: Doc;
  selection: Selection | undefined;
}

const TOKEN = /<(\/?)([a-z_0-9]+)((?:\s+[a-z_]+=(?:"[^"]*"|[^\s/>]+))*)\s*(\/?)>|([^<]+)/gy;
const ATTR = /([a-z_]+)=("[^"]*"|[^\s/>]+)/g;

function parseAttrs(text: string): Attrs | undefined {
  const attrs: Record<string, JsonValue> = {};
  for (const match of text.matchAll(ATTR)) attrs[match[1]!] = JSON.parse(match[2]!) as JsonValue;
  return Object.keys(attrs).length ? attrs : undefined;
}

interface OpenBlock {
  id: string;
  type: string;
  attrs?: Attrs;
  content?: Inline[];
  children?: Block[];
}

export function parse(text: string, schema: Schema = defaultSchema): Parsed {
  let counter = 0;
  const top: Block[] = [];
  const stack: OpenBlock[] = [];
  const marks: Mark[][] = [];
  let anchor: Point | undefined;
  let head: Point | undefined;
  let offset = 0;
  const add = (block: Block) => {
    const parent = stack[stack.length - 1];
    if (parent) parent.children!.push(block);
    else top.push(block);
  };
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(text); match; match = TOKEN.exec(text)) {
    const [, closing, tag, attrText, selfClosing, chars] = match;
    if (chars !== undefined) {
      const current = stack[stack.length - 1];
      if (!current?.content) {
        if (chars.trim() === "") continue;
        throw new Error(`Text outside a text block: ${chars}`);
      }
      let run = "";
      const flush = () => {
        if (!run) return;
        const active = marks.flat();
        current.content!.push(active.length ? { text: run, marks: active } : { text: run });
        offset += run.length;
        run = "";
      };
      for (const ch of chars) {
        if (ch === "|" || ch === "[" || ch === "]") {
          flush();
          const point = { blockId: current.id, offset };
          if (ch !== "]") anchor = point;
          if (ch !== "[") head = point;
        } else run += ch;
      }
      flush();
      continue;
    }
    let attrs = parseAttrs(attrText ?? "");
    const heading = /^h([1-6])$/.exec(tag!);
    const blockType = heading ? "heading" : blockAliases[tag!] ?? (schema.blocks.has(tag!) ? tag! : undefined);
    if (heading) attrs = { ...attrs, level: Number(heading[1]) };
    const markType = markAliases[tag!] ?? (schema.marks.has(tag!) ? tag! : undefined);
    const atomType = atomAliases[tag!] ?? (schema.atoms.has(tag!) ? tag! : undefined);
    if (blockType && !(markType && stack[stack.length - 1]?.content)) {
      if (closing) {
        const done = stack.pop()!;
        add({ id: done.id, type: done.type, ...(done.attrs ? { attrs: done.attrs } : {}), ...(done.content ? { content: done.content } : {}), ...(done.children ? { children: done.children } : {}) });
        continue;
      }
      const kind = schema.blocks.get(blockType)!.kind;
      const block: OpenBlock = { id: `b${++counter}`, type: blockType, ...(attrs ? { attrs } : {}) };
      if (kind === "atom" || selfClosing) {
        add(block as Block);
        continue;
      }
      if (kind === "text") {
        block.content = [];
        offset = 0;
      } else block.children = [];
      stack.push(block);
    } else if (markType) {
      if (closing) marks.pop();
      else marks.push([attrs ? { type: markType, attrs } : { type: markType }]);
    } else if (atomType) {
      const current = stack[stack.length - 1]!;
      const active = marks.flat();
      current.content!.push({ type: atomType, ...(attrs ? { attrs } : {}), ...(active.length ? { marks: active } : {}) });
      offset += 1;
    } else throw new Error(`Unknown tag <${tag}>`);
  }
  const selection: Selection | undefined = anchor && head ? { kind: "text", anchor, head } : undefined;
  return { doc: { blocks: top }, selection };
}

function attrText(attrs: Attrs | undefined, skip?: string): string {
  const entries = Object.entries(attrs ?? {}).filter(([key]) => key !== skip).sort(([a], [b]) => (a < b ? -1 : 1));
  return entries.map(([key, value]) => ` ${key}=${JSON.stringify(value)}`).join("");
}

function markOpen(mark: Mark): string {
  return `<${markTags[mark.type] ?? mark.type}${attrText(mark.attrs)}>`;
}
function markClose(mark: Mark): string {
  return `</${markTags[mark.type] ?? mark.type}>`;
}

/** Renders a doc (and selection) in the same text form `parse` reads. */
export function render(doc: Doc, selection?: Selection): string {
  const markers = new Map<string, Map<number, string>>();
  if (selection?.kind === "text") {
    const put = (point: Point, ch: string) => {
      const forBlock = markers.get(point.blockId) ?? new Map<number, string>();
      forBlock.set(point.offset, (forBlock.get(point.offset) ?? "") + ch);
      markers.set(point.blockId, forBlock);
    };
    if (selection.anchor.blockId === selection.head.blockId && selection.anchor.offset === selection.head.offset) put(selection.anchor, "|");
    else {
      put(selection.anchor, "[");
      put(selection.head, "]");
    }
  }
  const renderContent = (block: Block): string => {
    const at = markers.get(block.id);
    let out = "";
    let offset = 0;
    const marker = () => at?.get(offset) ?? "";
    const wrap = (inline: Inline, body: string) => {
      const marks = inline.marks ?? [];
      return marks.map(markOpen).join("") + body + [...marks].reverse().map(markClose).join("");
    };
    for (const inline of content(block)) {
      if (isTextRun(inline)) {
        let body = "";
        for (let i = 0; i < inline.text.length; i++) {
          body += marker() + inline.text[i];
          offset++;
        }
        out += wrap(inline, body);
      } else {
        out += marker() + wrap(inline, `<${atomTags[inline.type] ?? inline.type}${attrText(inline.attrs)}/>`);
        offset++;
      }
    }
    return out + marker();
  };
  const renderBlock = (block: Block): string => {
    const isHeading = block.type === "heading" && typeof block.attrs?.level === "number";
    const tag = isHeading ? `h${block.attrs!.level}` : blockTags[block.type] ?? block.type;
    const attrs = attrText(block.attrs, isHeading ? "level" : undefined);
    if (block.content) return `<${tag}${attrs}>${renderContent(block)}</${tag}>`;
    if (block.children) return `<${tag}${attrs}>${block.children.map(renderBlock).join("")}</${tag}>`;
    return `<${tag}${attrs}/>`;
  };
  return doc.blocks.map(renderBlock).join("");
}

function content(block: Block): readonly Inline[] {
  return block.content ?? [];
}
