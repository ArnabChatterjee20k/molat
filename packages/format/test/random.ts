// Seeded random documents for round-trip property tests.
import type { Block, Doc, Inline, JsonValue, Mark } from "@molat/engine";
import { markKey, normalizeInlines } from "../src/inline.ts";
import { schema } from "./schema.ts";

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

const pieces = ["a", "b", "word", " ", "  ", "*", "**", "_", "__", "`", "``", "\\", "[", "]", "(", ")", "<", ">", "<b>", "&", "&amp;", "#", "# ", "-", "- ", "+", "1.", "2)", "!", "~", "|", "\t", ":", "/", '"', "'", "=", "é", "😀", "<!--", "-->", "{#x}", "http://x.y", "www.a.b", "[!NOTE]", "$", "$$", "$5"];
const formulas = ["x", "x_1^2", "\\frac{a}{b}", "|x|", "a \\\\ b", "a\nb", "a\n\tb", "a\n    b", "a\n\nb", "\\$5", "\\|", "a$$", "- a", " x ", "", "# a\n> b", "`", "\\"];
const markChoices: Mark[] = [
  { type: "bold" },
  { type: "italic" },
  { type: "strike" },
  { type: "code" },
  { type: "underline" },
  { type: "subscript" },
  { type: "superscript" },
  { type: "link", attrs: { href: "https://a.b/c?d=1&e=(2)" } },
  { type: "link", attrs: { href: "rel path", title: 'T "q"' } },
  { type: "highlight", attrs: { color: "#ff0" } },
  { type: "highlight" },
  { type: "note", attrs: { id: "c1" } },
  { type: "note", attrs: { id: "c2" } },
];

export function randomDoc(random: () => number): Doc {
  let n = 0;
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const id = (): string => `r${++n}`;
  const text = (): string => Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(pieces)).join("");
  const order = Object.keys(schema.marks);
  const tex = (): string => (random() < 0.5 ? pick(formulas) : text());

  const inlines = (): Inline[] => {
    const result: Inline[] = [];
    const count = Math.floor(random() * 6);
    for (let i = 0; i < count; i++) {
      const marks: Mark[] = [];
      for (const m of markChoices) if (random() < 0.15) marks.push(m);
      // One link and one highlight at most, as the schema allows.
      const fitted = marks.filter((m, j) => m.type === "note" || marks.findIndex((other) => other.type === m.type) === j);
      fitted.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type) || JSON.stringify(a.attrs ?? {}).localeCompare(JSON.stringify(b.attrs ?? {})));
      const roll = random();
      const base: Inline = roll < 0.08 ? { type: "hard_break" } : roll < 0.14 ? { type: "mention", attrs: { id: "u1", label: "Ann <&>" } } : roll < 0.22 ? { type: "math", attrs: { tex: tex() } } : { text: text() };
      result.push(fitted.length ? { ...base, marks: fitted } : base);
    }
    return normalizeInlines(result);
  };

  const textBlock = (): Block => {
    const roll = random();
    if (roll < 0.15) return { id: id(), type: "heading", attrs: { level: 1 + Math.floor(random() * 6) }, content: inlines() };
    if (roll < 0.25) {
      const code = Array.from({ length: Math.floor(random() * 4) }, text).join(pick(["\n", "\n\n", ""]));
      return { id: id(), type: "code_block", ...(random() < 0.5 ? { attrs: { language: "js" } } : {}), content: code ? [{ text: code }] : [] };
    }
    return { id: id(), type: "paragraph", content: inlines() };
  };

  const blocks = (depth: number, count: number): Block[] =>
    Array.from({ length: count }, (): Block => {
      const roll = random();
      if (depth < 2 && roll < 0.12) {
        return { id: id(), type: "blockquote", children: blocks(depth + 1, 1 + Math.floor(random() * 2)) };
      }
      if (depth < 2 && roll < 0.2) {
        const tone = pick([undefined, "tip", "important", "warning", "caution", "from_later"]);
        return { id: id(), type: "callout", ...(tone ? { attrs: { tone } } : {}), children: blocks(depth + 1, 1 + Math.floor(random() * 2)) };
      }
      if (depth < 2 && roll < 0.24) return { id: id(), type: "toggle", children: blocks(depth + 1, 1 + Math.floor(random() * 3)) };
      if (roll > 0.97) {
        const depths = pick([undefined, 1, 2, 5]);
        return { id: id(), type: "table_of_contents", ...(depths ? { attrs: { depth: depths } } : {}) };
      }
      // At the top level only, as the schema has it.
      if (depth === 0 && roll >= 0.93) return { id: id(), type: "column_layout", children: Array.from({ length: 1 + Math.floor(random() * 5) }, () => ({ id: id(), type: "layout_column", children: blocks(1, 1 + Math.floor(random() * 2)) })) };
      if (depth < 2 && roll < 0.35) {
        const type = pick(["bullet_list", "ordered_list", "task_list"]);
        const itemType = type === "task_list" ? "task_item" : "list_item";
        const items = Array.from({ length: 1 + Math.floor(random() * 3) }, (): Block => {
          const children = [{ id: id(), type: "paragraph", content: inlines() }, ...blocks(depth + 1, Math.floor(random() * 2))];
          return { id: id(), type: itemType, ...(itemType === "task_item" && random() < 0.5 ? { attrs: { checked: true } } : {}), children };
        });
        return { id: id(), type, ...(type === "ordered_list" && random() < 0.3 ? { attrs: { start: 7 } } : {}), children: items };
      }
      if (roll < 0.4) return { id: id(), type: "horizontal_rule" };
      if (roll < 0.47) return { id: id(), type: "math_block", attrs: { tex: tex() } };
      return textBlock();
    });

  return { blocks: blocks(0, 1 + Math.floor(random() * 5)) };
}

// Content a schema doesn't know (from a newer client or a plugin): block, mark and atom types,
// attrs, and `extra` fields. Some names match Object.prototype, and one type has characters the
// Markdown fallback comment writes as a JSON string.
const extras: { [key: string]: JsonValue }[] = [{ rev: 2 }, { by: "agent", tags: ["a", "<b>"] }, { nested: { deep: [1, { q: "' & \"" }] } }, { "-->": "x>y" }, { constructor: 1 }];
const unknownMarks: Mark[] = [
  { type: "glow" },
  { type: "glow", attrs: { level: 2 } },
  { type: "__proto__" },
  { type: "bold", extra: { rev: 1 } },
  { type: "note", attrs: { id: "c3" }, extra: { resolved: false } },
  { type: "link", attrs: { href: "https://a.b", rel: "noopener" } },
  { type: "superscript", extra: { "-->": "<x>" } },
  { type: "" },
  { type: "", extra: { empty: true } },
];
const unknownAtoms: Inline[] = [
  { type: "spark", attrs: { size: 2, label: "S" } },
  { type: "toString" },
  { type: "hard_break", extra: { soft: true } },
  { type: "mention", attrs: { id: "u2", label: "Bo", color: "red" } },
  { type: "mention", attrs: { id: "u3" }, extra: { rev: 3 } },
];

/** Marks in the order readers give them: the schema's types in its order, then unknown types; ties by key. */
function inReadOrder(marks: Mark[]): Mark[] {
  const order = Object.keys(schema.marks);
  const rank = (type: string): number => (order.includes(type) ? order.indexOf(type) : order.length);
  return marks.sort((a, b) => rank(a.type) - rank(b.type) || markKey(a).localeCompare(markKey(b)));
}

/** A random document holding content the test schema doesn't know, and `extra` on blocks, inlines and marks. */
export function randomDocWithUnknown(random: () => number): Doc {
  let n = 0;
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const maybeExtra = <T extends object>(item: T, chance = 0.15): T => (random() < chance ? { ...item, extra: pick(extras) } : item);
  const id = (): string => `u${++n}`;
  const text = (): string => Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(pieces)).join("");

  const inlines = (): Inline[] => {
    const result: Inline[] = [];
    const count = Math.floor(random() * 6);
    for (let i = 0; i < count; i++) {
      const marks: Mark[] = [];
      for (const m of [...markChoices, ...unknownMarks]) if (random() < 0.1) marks.push(m);
      // One link, highlight, bold and superscript at most, as the schema allows; unknown types may overlap.
      const single = new Set(["link", "highlight", "bold", "superscript"]);
      const fitted = marks.filter((m, j) => !single.has(m.type) || marks.findIndex((other) => other.type === m.type) === j);
      const roll = random();
      const base: Inline = roll < 0.06 ? { type: "hard_break" } : roll < 0.1 ? { type: "mention", attrs: { id: "u1", label: "Ann" } } : roll < 0.2 ? pick(unknownAtoms) : maybeExtra({ text: text() });
      result.push(fitted.length ? { ...base, marks: inReadOrder(fitted) } : base);
    }
    return normalizeInlines(result);
  };

  const paragraph = (): Block => maybeExtra({ id: id(), type: "paragraph", ...(random() < 0.1 ? { attrs: { align: "center" } } : {}), content: inlines() });

  const blocks = (depth: number, count: number): Block[] =>
    Array.from({ length: count }, (): Block => {
      const roll = random();
      if (depth < 3 && roll < 0.1) return maybeExtra({ id: id(), type: "blockquote", children: blocks(depth + 1, 1 + Math.floor(random() * 2)) });
      if (depth < 3 && roll < 0.2) {
        const listType = pick(["bullet_list", "ordered_list", "task_list"]);
        const itemType = listType === "task_list" ? "task_item" : "list_item";
        const items = Array.from({ length: 1 + Math.floor(random() * 3) }, (): Block => maybeExtra({ id: id(), type: itemType, ...(itemType === "task_item" && random() < 0.5 ? { attrs: { checked: true } } : {}), children: [paragraph(), ...blocks(depth + 1, Math.floor(random() * 2))] }));
        return maybeExtra({ id: id(), type: listType, children: withUnknownAmong(items, depth) });
      }
      if (depth === 0 && roll < 0.25) {
        // Unknown blocks may sit anywhere: among a table's rows, a row's cells and a cell's blocks.
        const cell = (): Block => maybeExtra({ id: id(), type: pick(["table_cell", "table_header"]), children: withUnknownAmong([paragraph()], depth + 2) });
        const row = (): Block => maybeExtra({ id: id(), type: "table_row", children: withUnknownAmong(Array.from({ length: 1 + Math.floor(random() * 2) }, cell), depth + 1) });
        return maybeExtra({ id: id(), type: "table", children: withUnknownAmong(Array.from({ length: 1 + Math.floor(random() * 2) }, row), depth) });
      }
      if (depth < 3 && roll < 0.3) return maybeExtra({ id: id(), type: pick(["x-box", "constructor", "my box"]), ...(random() < 0.5 ? { attrs: { tone: "warn", n: [1, 2] } } : {}), children: blocks(depth + 1, Math.floor(random() * 3)) });
      if (roll < 0.4) return maybeExtra({ id: id(), type: pick(["aside", "valueOf"]), ...(random() < 0.5 ? { attrs: { lang: "x" } } : {}), content: inlines() });
      if (roll < 0.45) return maybeExtra({ id: id(), type: "math", content: [{ text: pick(["a\nb", "x^2\n\n```", "one line"]) }] });
      if (roll < 0.52) return maybeExtra({ id: id(), type: pick(["divider-x", "toString", "a b"]), ...(random() < 0.5 ? { attrs: { url: "https://e.x/v?a=1&b=-->" } } : {}) });
      if (roll < 0.57) return maybeExtra({ id: id(), type: "horizontal_rule" });
      if (roll < 0.62) return maybeExtra({ id: id(), type: "code_block", ...(random() < 0.5 ? { attrs: { language: "js" } } : {}), content: [{ text: "let a = 1;\nb" }] });
      if (roll < 0.67) return maybeExtra({ id: id(), type: "image", attrs: { src: "https://a.b/c.png", ...(random() < 0.5 ? { alt: pick(["A cat", "$x^*$", "$[a]$", "$5 \\\\ to $6", "`$a$` <b>"]) } : {}), ...(random() < 0.5 ? { caption: "C" } : {}), ...(random() < 0.3 ? { align: "center" } : {}) } });
      if (roll < 0.69) return maybeExtra({ id: id(), type: pick(["video_player", "audio_player", "file_download"]), attrs: { src: "https://a.b/c d.mp4?e=1&f=2", ...(random() < 0.5 ? { name: "C \"d\" *e*" } : {}), ...(random() < 0.3 ? { caption: "C" } : {}) } });
      if (roll < 0.72) return maybeExtra({ id: id(), type: "heading", attrs: { level: 2, ...(random() < 0.3 ? { anchor: "h" } : {}) }, content: inlines() });
      return paragraph();
    });

  // One unknown block of any shape (container, text or atom), sometimes, at a random place among `items`.
  function withUnknownAmong(items: Block[], depth: number): Block[] {
    if (random() >= 0.3) return items;
    const roll = random();
    const type = pick(["x-row", "constructor", "my cell", ""]);
    const attrs = random() < 0.5 ? { attrs: { tone: "warn" } } : {};
    const unknown: Block = maybeExtra(
      depth < 4 && roll < 0.4 ? { id: id(), type, ...attrs, children: blocks(depth + 1, Math.floor(random() * 2)) } : roll < 0.8 ? { id: id(), type, ...attrs, content: inlines() } : { id: id(), type, ...attrs },
    );
    const at = Math.floor(random() * (items.length + 1));
    return [...items.slice(0, at), unknown, ...items.slice(at)];
  }

  return { blocks: blocks(0, 1 + Math.floor(random() * 5)) };
}
