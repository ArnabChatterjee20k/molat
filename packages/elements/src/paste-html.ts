import { defaultSchemaSpec, isTextRun, MAX_INSERT_TEXT, schemaWithBlocks } from "@molat/engine";
import type { Attrs, AttrSpec, Block, BlockDefinition, Inline, Mark, SchemaSpec } from "@molat/engine";
import { fromHTML, fromTSV } from "@molat/format";

const MAX_LEVELS = 200;

/** Longest HTML read: a few hundred pages from Google Docs or Word, which style every piece of text at length. */
const MAX_PASTED_LENGTH = 10_000_000;
/** Most reading work (see ReadOptions.maxWork): several times what the longest documents need, read in about a second at worst. */
const MAX_PASTE_WORK = 400_000;

/**
 * The blocks pasted HTML stands for, read with the default read options: links and images that
 * aren't safe are dropped, and comment and suggestion marks are dropped with their text kept (a
 * reviewed passage then reads old and new text side by side). Names `schema` doesn't know are
 * dropped too, and so is what lacks an attr it needs (see `withoutUnknownNames`). Null when the
 * HTML can't be read (too long, nested too deep), so the view pastes the plain text instead; no
 * blocks when it holds nothing, for the same reason.
 */
export function readPastedHtml(html: string, schema: SchemaSpec = defaultSchemaSpec): readonly Block[] | null {
  const result = fromHTML(html, schema, { readsUnknownByTag: true, maxLength: MAX_PASTED_LENGTH, maxWork: MAX_PASTE_WORK });
  if (!result.ok) return null;
  const [first, ...others] = result.value.blocks;
  // HTML with nothing in it reads as one empty line, as a document holds at least one block.
  const isNothing = others.length === 0 && first !== undefined && first.type === schema.defaultBlock && first.content?.length === 0;
  return isNothing ? [] : withoutUnknownNames(result.value.blocks, schema);
}

/** The blocks of pasted plain text that holds a tab-separated table (see `fromTSV`). Null when it holds none, so the view pastes it line by line; throws when the table is too large, so the person is told too. */
export function readPastedText(text: string, schema: SchemaSpec = defaultSchemaSpec): readonly Block[] | null {
  if (!text.includes("\t") || !has(schema.blocks, "table")) return null;
  const result = fromTSV(text, schema, { maxLength: MAX_INSERT_TEXT });
  if (!result.ok) {
    // Too large. Its first lines tell a table, whose loss the person should hear of, from long indented text.
    const start = fromTSV(text.split("\n", 100).join("\n"), schema);
    if (start.ok && !start.value.blocks.some((block) => block.type === "table")) return null;
    throw new Error(result.error.message);
  }
  if (!result.value.blocks.some((block) => block.type === "table")) return null;
  return withoutUnknownNames(result.value.blocks, schema);
}

/** The default schema with an app's blocks, for reading what is pasted. A block named like another one is left out rather than refused with the rest. */
export function pasteSchema(customBlocks: readonly BlockDefinition[]): SchemaSpec {
  const byType = new Map<string, BlockDefinition>();
  for (const block of customBlocks) if (!has(defaultSchemaSpec.blocks, block.type) && !has(defaultSchemaSpec.atoms, block.type) && !byType.has(block.type)) byType.set(block.type, block);
  return schemaWithBlocks(defaultSchemaSpec, [...byType.values()]);
}

const has = (record: object, name: string): boolean => Object.prototype.hasOwnProperty.call(record, name);

function knownAttrs(attrs: Attrs | undefined, spec: { readonly attrs?: Readonly<Record<string, unknown>> } | undefined): { attrs?: Attrs } {
  if (!attrs || !spec?.attrs) return {};
  const kept = Object.fromEntries(Object.entries(attrs).filter(([name]) => has(spec.attrs!, name)));
  return Object.keys(kept).length > 0 ? { attrs: kept } : {};
}

/** Whether an attr without a default is missing: the engine refuses such a block, mark or atom. */
function lacksAttr(attrs: Attrs | undefined, spec: { readonly attrs?: Readonly<Record<string, AttrSpec>> }): boolean {
  return Object.entries(spec.attrs ?? {}).some(([name, attr]) => attr.default === undefined && !(attrs && has(attrs, name)));
}

/** The marks `schema` knows. Text under the same tags shares one array of marks, which `seen` keeps from being looked at again. */
function knownMarks(marks: readonly Mark[], schema: SchemaSpec, seen: Map<readonly Mark[], readonly Mark[]>): readonly Mark[] {
  let known = seen.get(marks);
  if (!known) {
    known = marks.filter((mark) => has(schema.marks, mark.type) && !lacksAttr(mark.attrs, schema.marks[mark.type]!)).map((mark) => ({ type: mark.type, ...knownAttrs(mark.attrs, schema.marks[mark.type]) }));
    seen.set(marks, known);
  }
  return known;
}

function knownInlines(content: readonly Inline[], schema: SchemaSpec, seen: Map<readonly Mark[], readonly Mark[]>): Inline[] {
  const out: Inline[] = [];
  for (const inline of content) {
    const marks = inline.marks ? knownMarks(inline.marks, schema, seen) : [];
    const withMarks = marks.length > 0 ? { marks } : {};
    if (isTextRun(inline)) out.push({ text: inline.text, ...withMarks });
    else if (has(schema.atoms, inline.type) && !lacksAttr(inline.attrs, schema.atoms[inline.type]!)) out.push({ type: inline.type, ...knownAttrs(inline.attrs, schema.atoms[inline.type]), ...withMarks });
  }
  return out;
}

/**
 * The blocks with every block, mark, atom and attr name `schema` doesn't know taken out, and every
 * `extra` field: pasting is a local edit, and the engine refuses a local edit that brings in a name
 * neither the schema nor the document has. A block of unknown type becomes its text as a default
 * block, or, for a container, its known children; an unknown atom block goes. A block, mark or atom
 * that lacks a required attr is treated the same way.
 */
export function withoutUnknownNames(blocks: readonly Block[], schema: SchemaSpec): Block[] {
  // Explicit stack of lists being converted, each with how far it has got: the top list is finished
  // before the one below resumes, so blocks keep their document order.
  const root: Block[] = [];
  const seen = new Map<readonly Mark[], readonly Mark[]>();
  const stack: { source: readonly Block[]; next: number; target: Block[]; depth: number; filler?: Block }[] = [{ source: blocks, next: 0, target: root, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.next >= frame.source.length || frame.depth > MAX_LEVELS) {
      stack.pop();
      // A container that lost all it held keeps an empty line, as the engine takes no empty container.
      if (frame.filler && frame.target.length === 0) frame.target.push(frame.filler);
      continue;
    }
    const block = frame.source[frame.next++]!;
    const { target, depth } = frame;
    const known = has(schema.blocks, block.type) ? schema.blocks[block.type] : undefined;
    const spec = known && !lacksAttr(block.attrs, known) ? known : undefined;
    if (!spec) {
      if (block.content) target.push({ id: block.id, type: schema.defaultBlock, content: knownInlines(block.content, schema, seen) });
      else if (block.children) stack.push({ source: block.children, next: 0, target, depth: depth + 1 });
      continue;
    }
    const base = { id: block.id, type: block.type, ...knownAttrs(block.attrs, spec) };
    if (spec.kind === "text") target.push({ ...base, content: knownInlines(block.content ?? [], schema, seen) });
    else if (spec.kind === "container") {
      const children: Block[] = [];
      target.push({ ...base, children });
      const filler = spec.children?.includes(schema.defaultBlock) ? { filler: { id: `${block.id}-text`, type: schema.defaultBlock, content: [] } } : {};
      stack.push({ source: block.children ?? [], next: 0, target: children, depth: depth + 1, ...filler });
    } else target.push(base);
  }
  return root;
}
