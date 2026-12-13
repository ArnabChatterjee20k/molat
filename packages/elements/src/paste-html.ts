import { defaultSchemaSpec, isTextRun } from "@molat/engine";
import type { Attrs, Block, Inline, Mark, SchemaSpec } from "@molat/engine";
import { fromHTML } from "@molat/format";

const MAX_LEVELS = 200;

/**
 * The blocks pasted HTML stands for, read with the default read options: links and images that
 * aren't safe are dropped, and comment and suggestion marks are dropped with their text kept (a
 * reviewed passage then reads old and new text side by side). Names `schema` doesn't know are
 * dropped too (see `withoutUnknownNames`). Null when the HTML can't be read (too long, nested too
 * deep), so the view pastes the plain text instead.
 */
export function readPastedHtml(html: string, schema: SchemaSpec = defaultSchemaSpec): readonly Block[] | null {
  const result = fromHTML(html, schema);
  return result.ok ? withoutUnknownNames(result.value.blocks, schema) : null;
}

const has = (record: object, name: string): boolean => Object.prototype.hasOwnProperty.call(record, name);

function knownAttrs(attrs: Attrs | undefined, spec: { readonly attrs?: Readonly<Record<string, unknown>> } | undefined): { attrs?: Attrs } {
  if (!attrs || !spec?.attrs) return {};
  const kept = Object.fromEntries(Object.entries(attrs).filter(([name]) => has(spec.attrs!, name)));
  return Object.keys(kept).length > 0 ? { attrs: kept } : {};
}

function knownInlines(content: readonly Inline[], schema: SchemaSpec): Inline[] {
  const out: Inline[] = [];
  for (const inline of content) {
    const marks: Mark[] = (inline.marks ?? []).filter((mark) => has(schema.marks, mark.type)).map((mark) => ({ type: mark.type, ...knownAttrs(mark.attrs, schema.marks[mark.type]) }));
    const withMarks = marks.length > 0 ? { marks } : {};
    if (isTextRun(inline)) out.push({ text: inline.text, ...withMarks });
    else if (has(schema.atoms, inline.type)) out.push({ type: inline.type, ...knownAttrs(inline.attrs, schema.atoms[inline.type]), ...withMarks });
  }
  return out;
}

/**
 * The blocks with every block, mark, atom and attr name `schema` doesn't know taken out, and every
 * `extra` field: pasting is a local edit, and the engine refuses a local edit that brings in a name
 * neither the schema nor the document has. A block of unknown type becomes its text as a default
 * block, or, for a container, its known children; an unknown atom block goes.
 */
export function withoutUnknownNames(blocks: readonly Block[], schema: SchemaSpec): Block[] {
  // Explicit stack of lists being converted, each with how far it has got: the top list is finished
  // before the one below resumes, so blocks keep their document order.
  const root: Block[] = [];
  const stack: { source: readonly Block[]; next: number; target: Block[]; depth: number }[] = [{ source: blocks, next: 0, target: root, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.next >= frame.source.length || frame.depth > MAX_LEVELS) {
      stack.pop();
      continue;
    }
    const block = frame.source[frame.next++]!;
    const { target, depth } = frame;
    const spec = has(schema.blocks, block.type) ? schema.blocks[block.type] : undefined;
    if (!spec) {
      if (block.content) target.push({ id: block.id, type: schema.defaultBlock, content: knownInlines(block.content, schema) });
      else if (block.children) stack.push({ source: block.children, next: 0, target, depth: depth + 1 });
      continue;
    }
    const base = { id: block.id, type: block.type, ...knownAttrs(block.attrs, spec) };
    if (spec.kind === "text") target.push({ ...base, content: knownInlines(block.content ?? [], schema) });
    else if (spec.kind === "container") {
      const children: Block[] = [];
      target.push({ ...base, children });
      stack.push({ source: block.children ?? [], next: 0, target: children, depth: depth + 1 });
    } else target.push(base);
  }
  return root;
}
