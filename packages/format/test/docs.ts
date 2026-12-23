// Documents shared by the Markdown and HTML tests.
import type { Block, Doc, Inline, Mark, Result } from "@molat/engine";

let next = 0;
const id = (): string => `x${(++next).toString(36)}`;

export const t = (text: string, ...marks: (string | Mark)[]): Inline =>
  marks.length ? { text, marks: marks.map((m) => (typeof m === "string" ? { type: m } : m)) } : { text };
export const p = (...content: Inline[]): Block => ({ id: id(), type: "paragraph", content });
export const h = (level: number, ...content: Inline[]): Block => ({ id: id(), type: "heading", attrs: { level }, content });
export const block = (type: string, children: Block[], attrs?: Block["attrs"]): Block => ({ id: id(), type, ...(attrs ? { attrs } : {}), children });
export const li = (...children: Block[]): Block => block("list_item", children);
export const task = (checked: boolean, ...children: Block[]): Block => block("task_item", children, checked ? { checked } : undefined);
export const ul = (...items: Block[]): Block => block("bullet_list", items);
export const ol = (start: number | undefined, ...items: Block[]): Block => block("ordered_list", items, start === undefined ? undefined : { start });
export const code = (text: string, language?: string): Block => ({ id: id(), type: "code_block", ...(language ? { attrs: { language } } : {}), content: text ? [{ text }] : [] });
export const hr = (): Block => ({ id: id(), type: "horizontal_rule" });
export const image = (attrs: Block["attrs"]): Block => ({ id: id(), type: "image", attrs });
export const doc = (...blocks: Block[]): Doc => ({ blocks });
export const link = (href: string, title?: string): Mark => ({ type: "link", attrs: title ? { href, title } : { href } });
export const br: Inline = { type: "hard_break" };
export const mention = (userId: string, label: string): Inline => ({ type: "mention", attrs: { id: userId, label } });
/** An anchored table: columns first, a header row (flagged), then body rows. Rows are made before the columns, so ids of what follows stay put. */
export const table = (header: string[], ...rows: string[][]): Block => {
  const tableRows = [header, ...rows].map((texts, r) => block("table_row", texts.map((text) => block("table_cell", [text ? p(t(text)) : p()], { column: "" })), r === 0 ? { header: true } : undefined));
  const columns = header.map((): Block => ({ id: id(), type: "table_column" }));
  for (const row of tableRows) row.children!.forEach((cell, c) => ((cell as { attrs?: Block["attrs"] }).attrs = { column: columns[c]!.id }));
  return block("table", [...columns, ...tableRows]);
};

/** One document with every block type and most inline features. */
export function everything(): Doc {
  next = 0;
  return doc(
    h(1, t("Molat "), t("format", "italic")),
    p(t("Plain, "), t("bold", "bold"), t(", "), t("both", "bold", "italic"), t(", "), t("code", "code"), t(", "), t("struck", "strike"), t(" and a "), t("link", link("https://molat.dev/docs", "Docs")), t(".")),
    p(t("Under", "underline"), t(" H"), t("2", "subscript"), t("O x"), t("2", "superscript"), t(" "), t("marked", { type: "highlight", attrs: { color: "#ff0" } }), t(" hi "), mention("u1", "Ann"), t(" line"), br, t("next line")),
    p(),
    ul(li(p(t("one"))), li(p(t("two")), ul(li(p(t("nested")))))),
    ol(3, li(p(t("three"))), li(p(t("four")))),
    block("task_list", [task(false, p(t("todo"))), task(true, p(t("done")))]),
    block("blockquote", [p(t("quoted")), ul(li(p(t("in a quote"))))]),
    code("const a = `x`;\n\nreturn a;\n", "ts"),
    hr(),
    image({ src: "https://molat.dev/a.png", alt: "A cat" }),
    image({ src: "b.png", alt: "Sized", width: 320, height: 200 }),
    table(["Name", "Role"], ["Ann", "Editor"], ["Bob", ""]),
    block("callout", [p(t("Heads up"))], { tone: "warning" }),
    block("toggle", [p(t("More "), t("here", "bold")), ul(li(p(t("hidden"))))]),
    { id: id(), type: "embed", attrs: { url: "https://example.com/v?a=1&b=-->" } },
    block("column_layout", [block("layout_column", [p(t("On the left"))]), block("layout_column", [p(t("On the right")), ul(li(p(t("too"))))])]),
  );
}

/** Drops ids, to compare documents read from Markdown written without ids. */
export function withoutIds(value: Doc): unknown {
  const strip = (b: Block): unknown => {
    const { id: _id, children, attrs, ...rest } = b;
    // A cell's column is the id of a column, so it goes with the ids.
    const { column: _column, ...otherAttrs } = attrs ?? {};
    const kept = attrs ? (Object.keys(otherAttrs).length ? { attrs: otherAttrs } : {}) : {};
    return children ? { ...rest, ...kept, children: children.map(strip) } : { ...rest, ...kept };
  };
  return value.blocks.map(strip);
}

/** The document a reader returned; fails the test when the reader returned an error. */
export function unwrap(result: Result<Doc>): Doc {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}
