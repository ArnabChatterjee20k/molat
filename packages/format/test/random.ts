// Seeded random documents for round-trip property tests.
import type { Block, Doc, Inline, Mark } from "@molat/engine";
import { normalizeInlines } from "../src/inline.ts";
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

const pieces = ["a", "b", "word", " ", "  ", "*", "**", "_", "__", "`", "``", "\\", "[", "]", "(", ")", "<", ">", "<b>", "&", "&amp;", "#", "# ", "-", "- ", "+", "1.", "2)", "!", "~", "|", "\t", ":", "/", '"', "'", "=", "é", "😀", "<!--", "-->", "{#x}", "http://x.y", "www.a.b"];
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
  { type: "comment", attrs: { id: "c1" } },
  { type: "comment", attrs: { id: "c2" } },
];

export function randomDoc(random: () => number): Doc {
  let n = 0;
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const id = (): string => `r${++n}`;
  const text = (): string => Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(pieces)).join("");
  const order = Object.keys(schema.marks);

  const inlines = (): Inline[] => {
    const result: Inline[] = [];
    const count = Math.floor(random() * 6);
    for (let i = 0; i < count; i++) {
      const marks: Mark[] = [];
      for (const m of markChoices) if (random() < 0.15) marks.push(m);
      // One link and one highlight at most, as the schema allows.
      const fitted = marks.filter((m, j) => m.type === "comment" || marks.findIndex((other) => other.type === m.type) === j);
      fitted.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type) || JSON.stringify(a.attrs ?? {}).localeCompare(JSON.stringify(b.attrs ?? {})));
      const roll = random();
      const base: Inline = roll < 0.08 ? { type: "hard_break" } : roll < 0.14 ? { type: "mention", attrs: { id: "u1", label: "Ann <&>" } } : { text: text() };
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
      if (depth < 2 && roll < 0.3) {
        const type = pick(["bullet_list", "ordered_list", "task_list"]);
        const itemType = type === "task_list" ? "task_item" : "list_item";
        const items = Array.from({ length: 1 + Math.floor(random() * 3) }, (): Block => {
          const children = [{ id: id(), type: "paragraph", content: inlines() }, ...blocks(depth + 1, Math.floor(random() * 2))];
          return { id: id(), type: itemType, ...(itemType === "task_item" && random() < 0.5 ? { attrs: { checked: true } } : {}), children };
        });
        return { id: id(), type, ...(type === "ordered_list" && random() < 0.3 ? { attrs: { start: 7 } } : {}), children: items };
      }
      if (roll < 0.35) return { id: id(), type: "horizontal_rule" };
      return textBlock();
    });

  return { blocks: blocks(0, 1 + Math.floor(random() * 5)) };
}
