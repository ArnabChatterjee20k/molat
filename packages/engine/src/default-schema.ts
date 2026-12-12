import { createSchema } from "./create-schema.ts";
import type { AttrSpec, SchemaSpec } from "./schema.ts";
import { isSafeImageUrl, isSafeLinkUrl } from "./url.ts";

const isString = (value: unknown): boolean => typeof value === "string";
const isStringOrNull = (value: unknown): boolean => value === null || typeof value === "string";
const isSizeOrNull = (value: unknown): boolean => value === null || (typeof value === "number" && Number.isFinite(value) && value > 0);

const requiredString: AttrSpec = { validate: isString };
const optionalString: AttrSpec = { default: null, validate: isStringOrNull };
// Docs and agent ops can only hold link targets and image sources that are safe to render.
const linkUrl: AttrSpec = { validate: (value) => typeof value === "string" && isSafeLinkUrl(value) };
const imageUrl: AttrSpec = { validate: (value) => typeof value === "string" && isSafeImageUrl(value) };

const flowBlocks = ["paragraph", "heading", "blockquote", "bullet_list", "ordered_list", "task_list", "code_block", "horizontal_rule", "image"];
const markTypes = ["bold", "italic", "underline", "strike", "code", "link", "highlight", "subscript", "superscript"];

/** The block, mark and atom types every Molat package agrees on. Other packages rely on these names. */
export const defaultSchemaSpec: SchemaSpec = {
  blocks: {
    paragraph: { kind: "text" },
    heading: {
      kind: "text",
      attrs: { level: { default: 1, validate: (value) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 6 } },
      next: "paragraph",
    },
    blockquote: { kind: "container", children: flowBlocks },
    bullet_list: { kind: "container", children: ["list_item"], list: true },
    ordered_list: {
      kind: "container",
      children: ["list_item"],
      list: true,
      attrs: { start: { default: 1, validate: (value) => Number.isInteger(value) && (value as number) >= 0 } },
    },
    list_item: { kind: "container", children: flowBlocks },
    task_list: { kind: "container", children: ["task_item"], list: true },
    task_item: { kind: "container", children: flowBlocks, attrs: { checked: { default: false, validate: (value) => typeof value === "boolean" } } },
    code_block: { kind: "text", code: true, marks: [], atoms: [], attrs: { language: optionalString }, next: "paragraph" },
    horizontal_rule: { kind: "atom" },
    image: {
      kind: "atom",
      attrs: { src: imageUrl, alt: optionalString, width: { default: null, validate: isSizeOrNull }, height: { default: null, validate: isSizeOrNull } },
    },
  },
  marks: {
    bold: {},
    italic: {},
    underline: {},
    strike: {},
    // Code text keeps links but drops every other mark.
    code: { excludes: markTypes.filter((type) => type !== "code" && type !== "link") },
    link: { attrs: { href: linkUrl, title: optionalString }, inclusive: false },
    highlight: { attrs: { color: optionalString } },
    subscript: { excludes: ["superscript"] },
    superscript: { excludes: ["subscript"] },
  },
  atoms: {
    hard_break: {},
    mention: { attrs: { id: requiredString, label: optionalString } },
  },
  topLevel: flowBlocks,
  defaultBlock: "paragraph",
};

export const defaultSchema = createSchema(defaultSchemaSpec);
