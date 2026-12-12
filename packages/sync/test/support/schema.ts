// A small schema for sync tests, and a test-only validity check (the engine will own the real one).
import type { Attrs, Block, Doc, Inline, InlineAtom, Mark, SchemaSpec } from "@molat/engine";

const anyBlock = ["paragraph", "heading", "quote", "image"];

export const testSchema: SchemaSpec = {
  blocks: {
    paragraph: { kind: "text" },
    heading: { kind: "text", attrs: { level: { default: 1, validate: (v) => v === 1 || v === 2 || v === 3 } }, next: "paragraph" },
    quote: { kind: "container", children: anyBlock },
    image: { kind: "atom", attrs: { src: { validate: (v) => typeof v === "string" } } },
  },
  marks: {
    bold: {},
    italic: {},
    link: { attrs: { href: { validate: (v) => typeof v === "string" } }, inclusive: false },
    code: { excludes: ["bold", "italic"] },
    comment: { attrs: { id: { validate: (v) => typeof v === "string" } }, allowsOverlap: true },
  },
  atoms: { mention: { attrs: { id: { validate: (v) => typeof v === "string" } } } },
  topLevel: anyBlock,
  defaultBlock: "paragraph",
};

/** Problems that make `doc` invalid for `schema`; empty when it is valid. */
export function schemaProblems(doc: Doc, schema: SchemaSpec = testSchema): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();

  const checkAttrs = (where: string, attrs: Attrs | undefined, specs: Record<string, { validate?: (v: never) => boolean }> | undefined): void => {
    for (const [key, value] of Object.entries(attrs ?? {})) {
      const spec = specs?.[key];
      if (!spec) problems.push(`${where}: unknown attr ${key}`);
      else if (spec.validate && !spec.validate(value as never)) problems.push(`${where}: bad value for ${key}`);
    }
  };
  const checkMarks = (where: string, marks: readonly Mark[] | undefined): void => {
    for (const mark of marks ?? []) {
      for (const other of marks ?? []) {
        if (other.type !== mark.type && (schema.marks[mark.type]?.excludes ?? []).includes(other.type)) {
          problems.push(`${where}: ${mark.type} and ${other.type} on the same text`);
        }
      }
      const spec = schema.marks[mark.type];
      if (!spec) problems.push(`${where}: unknown mark ${mark.type}`);
      else checkAttrs(`${where} mark ${mark.type}`, mark.attrs, spec.attrs);
    }
  };
  const checkInline = (where: string, inline: Inline): void => {
    checkMarks(where, inline.marks);
    if ("text" in inline && typeof inline.text === "string") return;
    const atom = inline as InlineAtom;
    const spec = schema.atoms[atom.type];
    if (!spec) problems.push(`${where}: unknown atom ${atom.type}`);
    else checkAttrs(`${where} atom ${atom.type}`, atom.attrs, spec.attrs);
  };
  const checkBlock = (block: Block, allowed: readonly string[]): void => {
    const where = `block ${block.id}`;
    if (seen.has(block.id)) problems.push(`${where}: duplicate id`);
    seen.add(block.id);
    const spec = schema.blocks[block.type];
    if (!spec) return void problems.push(`${where}: unknown type ${block.type}`);
    if (!allowed.includes(block.type)) problems.push(`${where}: ${block.type} not allowed here`);
    checkAttrs(where, block.attrs, spec.attrs);
    if (spec.kind === "text") {
      if (!block.content || block.children) problems.push(`${where}: text block needs content and no children`);
      for (const inline of block.content ?? []) checkInline(where, inline);
    } else if (spec.kind === "container") {
      if (!block.children || block.content) problems.push(`${where}: container needs children and no content`);
      for (const child of block.children ?? []) checkBlock(child, spec.children ?? []);
    } else if (block.children || block.content) problems.push(`${where}: atom block has content or children`);
  };
  for (const block of doc.blocks) checkBlock(block, schema.topLevel);
  return problems;
}
