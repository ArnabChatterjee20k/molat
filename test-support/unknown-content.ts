// Random documents with content the default schema doesn't know (block types, marks, atoms, attrs and
// `extra` fields), for exporter tests. Every document passes the engine's validateDoc with defaultSchema.
//
// Text that exporters should keep carries a marker: `k<n>k` in known text blocks, `u<n>u` in unknown
// blocks and in unknown atoms' labels (exporters keep the text of what they can't represent). What they
// must leave out (unknown attrs, extra, unknown marks' attrs) carries `hiddenMarker`.
import { normalizeContent, type Block, type Doc, type Inline, type JsonValue, type Mark } from "@molat/engine";

export const hiddenMarker = "zzhiddenzz";

export interface DocWithUnknown {
  readonly doc: Doc;
  /** Markers that must appear in the exported text. */
  readonly shown: readonly string[];
}

/** A small seeded random source (mulberry32), so a failing case can be replayed from its seed. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Names chosen to break writers that put a type name into markup: XML names, quotes, entities, and names of built-ins.
const unknownBlockTypes = ["callout", "w:p", "a:t", "<x>", 'a"b', "a&b", "constructor", "toString", "__proto__", "my block", "-->", "]]>"];
const unknownMarkTypes = ["footnote", "w:b", "<i>", "hasOwnProperty", 'q"t'];
const unknownAtomTypes = ["emoji", "w:br", "<br/>", "valueOf", "&amp;"];
const hostile = ["<", ">", "&", '"', "'", "<w:p/>", "]]>", "&amp;", "\t", "é"];

const hiddenValues: readonly JsonValue[] = [hiddenMarker, { note: hiddenMarker }, [1, hiddenMarker], { deep: { deeper: [hiddenMarker] } }];
const hiddenKeys = ["note", "w:val", "<k>", 'a"b', "constructor", "toString", "__proto__"];

/** An object with a key that comes from the hostile list, built so `constructor` is an own property. */
function hiddenObject(random: () => number): { [key: string]: JsonValue } {
  const out: { [key: string]: JsonValue } = {};
  const key = hiddenKeys[Math.floor(random() * hiddenKeys.length)]!;
  Object.defineProperty(out, key, { value: hiddenValues[Math.floor(random() * hiddenValues.length)]!, enumerable: true, writable: true, configurable: true });
  return out;
}

export function randomDocWithUnknown(random: () => number): DocWithUnknown {
  let n = 0;
  const shown: string[] = [];
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const chance = (p: number) => random() < p;
  const id = () => `b${++n}`;
  const marker = (kind: "k" | "u") => {
    const value = `${kind}${++n}${kind}`;
    shown.push(value);
    return value;
  };
  const withExtra = <T extends object>(item: T): T => (chance(0.2) ? { ...item, extra: hiddenObject(random) } : item);
  const withHiddenAttrs = <T extends object>(item: T): T =>
    chance(0.2) ? { ...item, attrs: { ...(item as { attrs?: { [key: string]: JsonValue } }).attrs, ...hiddenObject(random) } } : item;

  const marks = (): Mark[] | undefined => {
    const out: Mark[] = [];
    // One known mark at most, so no schema exclusion applies; unknown marks may stack on it.
    if (chance(0.3)) out.push(withExtra(pick<Mark>([{ type: "bold" }, { type: "italic" }, { type: "code" }, { type: "link", attrs: { href: "https://example.com/a?b=1&c=2" } }, { type: "highlight", attrs: { color: "#ff0" } }])));
    if (chance(0.25)) out.push(withExtra({ type: pick(unknownMarkTypes), ...(chance(0.5) ? { attrs: hiddenObject(random) } : {}) }));
    return out.length > 0 ? out : undefined;
  };

  const inlines = (kind: "k" | "u", allowAtoms: boolean): Inline[] => {
    const out: Inline[] = [];
    const count = 1 + Math.floor(random() * 4);
    for (let i = 0; i < count; i++) {
      const roll = random();
      const runMarks = marks();
      let inline: Inline;
      if (allowAtoms && roll < 0.15) {
        // An unknown atom: with a label, which exporters write as text, or with hidden attrs only.
        inline = chance(0.5) ? { type: pick(unknownAtomTypes), attrs: { label: marker("u") } } : { type: pick(unknownAtomTypes), ...(chance(0.5) ? { attrs: hiddenObject(random) } : {}) };
      } else if (allowAtoms && roll < 0.2) {
        inline = withHiddenAttrs({ type: "mention", attrs: { id: "p1", label: marker(kind) } });
      } else if (allowAtoms && roll < 0.25) {
        inline = { type: "hard_break" };
      } else {
        inline = { text: `${marker(kind)} ${pick(hostile)} ` };
      }
      out.push(withExtra(runMarks ? { ...inline, marks: runMarks } : inline));
    }
    return [...normalizeContent(out)];
  };

  const textBlock = (): Block => {
    const roll = random();
    if (roll < 0.15) return withExtra(withHiddenAttrs({ id: id(), type: "heading", attrs: { level: 1 + Math.floor(random() * 6) }, content: inlines("k", true) }));
    if (roll < 0.25) return withExtra(withHiddenAttrs({ id: id(), type: "code_block", attrs: { language: chance(0.5) ? "js" : null }, content: [{ text: `${marker("k")} <x> & "q"` }] }));
    return withExtra(withHiddenAttrs({ id: id(), type: "paragraph", content: inlines("k", true) }));
  };

  const listItem = (depth: number, type: "list_item" | "task_item"): Block => {
    const children = [textBlock(), ...blocks(depth + 1, Math.floor(random() * 2))];
    return withExtra(withHiddenAttrs(type === "task_item" ? { id: id(), type, attrs: { checked: chance(0.5) }, children } : { id: id(), type, children }));
  };

  const blocks = (depth: number, count: number): Block[] =>
    Array.from({ length: count }, (): Block => {
      const roll = random();
      const nests = depth < 3;
      if (nests && roll < 0.1) return withExtra(withHiddenAttrs({ id: id(), type: "blockquote", children: blocks(depth + 1, 1 + Math.floor(random() * 2)) }));
      if (nests && roll < 0.2) {
        const type = pick(["bullet_list", "ordered_list", "task_list"] as const);
        const itemType = type === "task_list" ? "task_item" : "list_item";
        const items = Array.from({ length: 1 + Math.floor(random() * 3) }, () => listItem(depth, itemType));
        // Unknown blocks may sit anywhere, a list included.
        if (chance(0.3)) items.splice(Math.floor(random() * (items.length + 1)), 0, unknownBlock(depth));
        return withExtra(withHiddenAttrs({ id: id(), type, ...(type === "ordered_list" ? { attrs: { start: 3 } } : {}), children: items }));
      }
      if (roll < 0.35) return unknownBlock(depth);
      if (roll < 0.4) return withExtra(withHiddenAttrs({ id: id(), type: "horizontal_rule" }));
      if (roll < 0.45) return withExtra(withHiddenAttrs({ id: id(), type: "image", attrs: { src: "https://example.com/a.png", alt: null, width: null, height: null } }));
      return textBlock();
    });

  // An unknown block: a container (its children are known or unknown), a text block, or an atom.
  const unknownBlock = (depth: number): Block => {
    const type = pick(unknownBlockTypes);
    const attrs = chance(0.5) ? { attrs: hiddenObject(random) } : {};
    const roll = random();
    if (depth < 3 && roll < 0.4) return withExtra({ id: id(), type, ...attrs, children: blocks(depth + 1, 1 + Math.floor(random() * 2)) });
    if (roll < 0.8) return withExtra({ id: id(), type, ...attrs, content: inlines("u", true) });
    return withExtra({ id: id(), type, ...attrs });
  };

  return { doc: { blocks: blocks(0, 1 + Math.floor(random() * 5)) }, shown };
}
