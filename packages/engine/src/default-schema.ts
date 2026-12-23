import { createSchema } from "./create-schema.ts";
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK, reviewMarkSpecs } from "./review.ts";
import type { AttrSpec, SchemaSpec } from "./schema.ts";

const isString = (value: unknown): boolean => typeof value === "string";
const isStringOrNull = (value: unknown): boolean => value === null || typeof value === "string";
const isWord = (value: unknown): boolean => typeof value === "string" && /^[a-z][a-z_-]{0,31}$/.test(value);
const isSizeOrNull = (value: unknown): boolean => value === null || (typeof value === "number" && Number.isFinite(value) && value > 0);

const requiredString: AttrSpec = { validate: isString };
const optionalString: AttrSpec = { default: null, validate: isStringOrNull };
// Link targets and image sources are kept as written, so no document is refused or loses
// content over one URL; readers, writers and renderers check them with isSafeLinkUrl and
// isSafeImageUrl before they follow or show one, and a video's, a sound's or a file's with isSafeMediaSrc.

const mediaAttrs: Record<string, AttrSpec> = { src: requiredString, name: optionalString, caption: optionalString };

const flowBlocks = ["paragraph", "heading", "blockquote", "bullet_list", "ordered_list", "task_list", "code_block", "horizontal_rule", "image", "video_player", "audio_player", "file_download", "table", "callout", "toggle", "table_of_contents", "math_block"];
const isPositiveInteger = (value: unknown): boolean => Number.isInteger(value) && (value as number) >= 1;
const flag: AttrSpec = { default: false, validate: (value) => typeof value === "boolean" };
// A cell names the table_column it starts in; its place in the row follows that column (see tableGrid).
const cellAttrs: Record<string, AttrSpec> = {
  column: optionalString,
  colspan: { default: 1, validate: isPositiveInteger },
  rowspan: { default: 1, validate: isPositiveInteger },
};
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
    // A tone this version doesn't know (from a newer one) is kept, and shows as a note: see calloutTone.
    callout: { kind: "container", children: flowBlocks, attrs: { tone: { default: "note", validate: isWord } } },
    // Its first child is the title: see toggle.ts.
    toggle: { kind: "container", children: flowBlocks },
    // Two to four columns side by side: see columns.ts. Only at the top level, so never one in another.
    column_layout: { kind: "container", children: ["layout_column"] },
    layout_column: { kind: "container", children: flowBlocks },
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
    // Code takes no formatting, but can be commented on and suggested.
    code_block: { kind: "text", code: true, marks: [COMMENT_MARK, INSERTION_MARK, DELETION_MARK], atoms: [], attrs: { language: optionalString }, next: "paragraph" },
    horizontal_rule: { kind: "atom" },
    image: {
      kind: "atom",
      attrs: {
        src: requiredString,
        alt: optionalString,
        width: { default: null, validate: isSizeOrNull },
        height: { default: null, validate: isSizeOrNull },
        // One this version doesn't know (from a newer one) is kept, and shows as none: see imageAlign.
        align: { default: null, validate: (value) => value === null || isWord(value) },
        caption: optionalString,
      },
    },
    // A formula on a line of its own, as TeX. TeX that can't be drawn is kept, and shows as its source.
    math_block: { kind: "atom", attrs: { tex: requiredString } },
    video_player: { kind: "atom", attrs: mediaAttrs },
    audio_player: { kind: "atom", attrs: mediaAttrs },
    // A file to download; its size is in bytes.
    file_download: { kind: "atom", attrs: { ...mediaAttrs, size: { default: null, validate: (value) => value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0) } } },
    // The list itself is not stored: see contents.ts. depth is the deepest heading level it lists.
    table_of_contents: { kind: "atom", attrs: { depth: { default: 3, validate: (value) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 6 } } },
    table: { kind: "container", children: ["table_caption", "table_column", "table_row"] },
    table_caption: { kind: "text" },
    table_column: {
      kind: "atom",
      attrs: {
        width: { default: null, validate: isSizeOrNull },
        header: flag,
        align: { default: null, validate: (value) => value === null || value === "left" || value === "center" || value === "right" },
      },
    },
    table_row: { kind: "container", children: ["table_cell", "table_header"], attrs: { header: flag } },
    table_cell: { kind: "container", children: flowBlocks, attrs: cellAttrs },
    // A header cell outside a header row or column, as HTML's <th> allows.
    table_header: { kind: "container", children: flowBlocks, attrs: cellAttrs },
  },
  marks: {
    bold: {},
    italic: {},
    underline: {},
    strike: {},
    // Code text keeps links but drops every other mark.
    code: { excludes: markTypes.filter((type) => type !== "code" && type !== "link") },
    link: { attrs: { href: requiredString, title: optionalString }, inclusive: false },
    highlight: { attrs: { color: optionalString } },
    subscript: { excludes: ["superscript"] },
    superscript: { excludes: ["subscript"] },
    // Comment anchors and suggestions (see review.ts).
    ...reviewMarkSpecs,
  },
  atoms: {
    hard_break: {},
    mention: { attrs: { id: requiredString, label: optionalString } },
    // A formula in a line of text, as TeX.
    math: { attrs: { tex: requiredString } },
  },
  topLevel: [...flowBlocks, "column_layout"],
  defaultBlock: "paragraph",
};

export const defaultSchema = createSchema(defaultSchemaSpec);
