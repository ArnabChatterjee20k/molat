// The engine's default schema names (issue 2), plus tables and two extension types, for tests.
import type { BlockSpec, SchemaSpec } from "@molat/engine";

const flow = ["paragraph", "heading", "blockquote", "bullet_list", "ordered_list", "task_list", "code_block", "horizontal_rule", "image", "table", "callout", "toggle", "table_of_contents", "embed", "math_block"];
const itemChildren = ["paragraph", "heading", "bullet_list", "ordered_list", "task_list", "code_block", "blockquote", "horizontal_rule", "image", "callout", "toggle", "table_of_contents", "math_block"];
const cell: BlockSpec = { kind: "container", children: ["paragraph"], attrs: { column: { default: null }, colspan: { default: 1 }, rowspan: { default: 1 } } };

export const schema: SchemaSpec = {
  blocks: {
    paragraph: { kind: "text" },
    heading: { kind: "text", attrs: { level: { validate: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 6 } }, next: "paragraph" },
    blockquote: { kind: "container", children: flow },
    bullet_list: { kind: "container", children: ["list_item"] },
    ordered_list: { kind: "container", children: ["list_item"], attrs: { start: { default: 1 } } },
    list_item: { kind: "container", children: itemChildren },
    task_list: { kind: "container", children: ["task_item"] },
    task_item: { kind: "container", children: itemChildren, attrs: { checked: { default: false } } },
    code_block: { kind: "text", marks: [], atoms: [], attrs: { language: { default: null } } },
    horizontal_rule: { kind: "atom" },
    image: { kind: "atom", attrs: { src: {}, alt: { default: null }, title: { default: null }, width: { default: null }, height: { default: null } } },
    table: { kind: "container", children: ["table_caption", "table_column", "table_row"] },
    table_caption: { kind: "text" },
    table_column: { kind: "atom", attrs: { width: { default: null }, header: { default: false }, align: { default: null } } },
    table_row: { kind: "container", children: ["table_header", "table_cell"], attrs: { header: { default: false } } },
    table_header: cell,
    table_cell: cell,
    toggle: { kind: "container", children: flow },
    table_of_contents: { kind: "atom", attrs: { depth: { default: 3 } } },
    column_layout: { kind: "container", children: ["layout_column"] },
    layout_column: { kind: "container", children: flow },
    callout: { kind: "container", children: flow, attrs: { tone: { default: "note" } } },
    embed: { kind: "atom", attrs: { url: {} } },
    math_block: { kind: "atom", attrs: { tex: {} } },
  },
  marks: {
    link: { attrs: { href: {}, title: { default: null } }, inclusive: false },
    bold: {},
    italic: {},
    underline: {},
    strike: {},
    code: {},
    highlight: { attrs: { color: { default: null } } },
    subscript: {},
    superscript: {},
    note: { attrs: { id: {} }, allowsOverlap: true },
  },
  atoms: {
    hard_break: {},
    mention: { attrs: { id: {}, label: { default: null } } },
    math: { attrs: { tex: {} } },
  },
  topLevel: [...flow, "column_layout"],
  defaultBlock: "paragraph",
};

/** Ids b1, b2, … so outputs are stable. */
export function countingIds(prefix = "n"): () => string {
  let n = 0;
  return () => `${prefix}${++n}`;
}
