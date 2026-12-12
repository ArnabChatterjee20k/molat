// The engine's default schema names (issue 2), plus tables and two extension types, for tests.
import type { BlockSpec, SchemaSpec } from "@molat/engine";

const flow = ["paragraph", "heading", "blockquote", "bullet_list", "ordered_list", "task_list", "code_block", "horizontal_rule", "image", "table", "callout", "embed"];
const itemChildren = ["paragraph", "heading", "bullet_list", "ordered_list", "task_list", "code_block", "blockquote", "horizontal_rule", "image"];
const cell: BlockSpec = { kind: "container", children: ["paragraph"] };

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
    table: { kind: "container", children: ["table_row"] },
    table_row: { kind: "container", children: ["table_header", "table_cell"] },
    table_header: cell,
    table_cell: cell,
    callout: { kind: "container", children: ["paragraph", "bullet_list"], attrs: { tone: { default: "info" } } },
    embed: { kind: "atom", attrs: { url: {} } },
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
    comment: { attrs: { id: {} }, allowsOverlap: true },
  },
  atoms: {
    hard_break: {},
    mention: { attrs: { id: {}, label: { default: null } } },
  },
  topLevel: flow,
  defaultBlock: "paragraph",
};

/** Ids b1, b2, … so outputs are stable. */
export function countingIds(prefix = "n"): () => string {
  let n = 0;
  return () => `${prefix}${++n}`;
}
