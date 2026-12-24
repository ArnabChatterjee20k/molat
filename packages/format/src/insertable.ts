// What is read from text on its way into a document that is being edited. A reader keeps names the schema doesn't know,
// as a document from a newer app may hold them. The engine refuses them in a local edit, with everything else in it, so
// one title on an image would keep a whole answer out.
import { findAttrsProblem, isTextRun, MAX_BLOCK_DEPTH } from "@molat/engine";
import type { Attrs, Block, BlockId, Inline, JsonValue, Mark, SchemaSpec } from "@molat/engine";
import { lacksAttr, type Draft } from "./draft.ts";
import { append } from "./append.ts";
import { withMarks, withRunExtras } from "./inline.ts";
import { own } from "./own.ts";

/** Containers below this level become the blocks of text in them. The rest of the engine's limit is for the ones a block needs around it, such as a list around an item. */
const maxContainerDepth = MAX_BLOCK_DEPTH - 10;

/** Attrs that say in words what a block or atom shows, the best one first. */
const wordsAttrs = ["label", "caption", "alt", "name", "tex", "title"] as const;

type Specs = Parameters<typeof lacksAttr>[1];

/** The attrs the schema knows, without any that is too large or nested too deep for the engine. */
function knownAttrs(attrs: Attrs | undefined, specs: Specs): Record<string, JsonValue> | undefined {
  let kept = Object.entries(attrs ?? {}).filter(([name]) => own(specs, name) !== undefined);
  while (kept.length > 0) {
    const known = Object.fromEntries(kept) as Record<string, JsonValue>;
    const problem = findAttrsProblem(known);
    if (!problem) return known;
    kept = kept.filter(([name]) => name !== problem.attr);
  }
  return undefined;
}

function wordsOf(attrs: Attrs | undefined): string {
  for (const name of wordsAttrs) {
    const words = own(attrs, name);
    if (typeof words === "string" && words.trim() !== "") return words;
  }
  return "";
}

class Insertable {
  private readonly schema: SchemaSpec;
  /** Text under the same tags shares one array of marks, looked at once. */
  private readonly marks = new Map<readonly Mark[], readonly Mark[]>();

  constructor(schema: SchemaSpec) {
    this.schema = schema;
  }

  private knownMarks(marks: readonly Mark[]): readonly Mark[] {
    let known = this.marks.get(marks);
    if (!known) {
      known = marks.flatMap((mark) => {
        const spec = own(this.schema.marks, mark.type);
        const attrs = knownAttrs(mark.attrs, spec?.attrs);
        return spec && !lacksAttr(attrs, spec.attrs) ? [attrs ? { type: mark.type, attrs } : { type: mark.type }] : [];
      });
      this.marks.set(marks, known);
    }
    return known;
  }

  private inlines(content: readonly Inline[]): Inline[] {
    const out: Inline[] = [];
    for (const inline of withRunExtras(content)) {
      const marks = inline.marks ? this.knownMarks(inline.marks) : [];
      if (isTextRun(inline)) {
        out.push(withMarks({ text: inline.text }, marks));
        continue;
      }
      const spec = own(this.schema.atoms, inline.type);
      const attrs = knownAttrs(inline.attrs, spec?.attrs);
      if (spec && !lacksAttr(attrs, spec.attrs)) out.push(withMarks(attrs ? { type: inline.type, attrs } : { type: inline.type }, marks));
      else {
        const text = wordsOf(inline.attrs);
        if (text) out.push(withMarks({ text }, marks));
      }
    }
    return out;
  }

  private textBlock(content: Inline[]): Draft {
    return { type: this.schema.defaultBlock, content };
  }

  blocks(drafts: readonly Draft[], depth: number): Draft[] {
    const out: Draft[] = [];
    for (const draft of drafts) append(out, this.block(draft, depth));
    return out;
  }

  private block(draft: Draft, depth: number): Draft[] {
    const spec = own(this.schema.blocks, draft.type);
    const attrs = knownAttrs(draft.attrs, spec?.attrs);
    const isKnown = spec !== undefined && !lacksAttr(attrs, spec.attrs);
    if (draft.children && (!isKnown || (spec.kind === "container" && depth > maxContainerDepth))) return this.blocks(draft.children, depth);
    if (!isKnown) {
      if (draft.content) return [this.textBlock(this.inlines(draft.content))];
      const text = wordsOf(draft.attrs);
      return text ? [this.textBlock([{ text }])] : [];
    }
    const { attrs: _attrs, extra: _extra, ...rest } = draft;
    const known: Draft = attrs ? { ...rest, attrs } : rest;
    if (draft.content) known.content = this.inlines(draft.content);
    if (draft.children) known.children = this.blocks(draft.children, depth + 1);
    if (draft.asText) known.asText = this.block(draft.asText, depth)[0]!;
    return [known];
  }
}

/**
 * The drafts without what a local edit may not bring into a document of this schema. An attr, mark or `extra` field the
 * schema doesn't know goes. A block or atom of such a type, or one that lacks what its type needs, becomes its text; a
 * container becomes what it holds. Blocks nested deeper than the engine takes move up. Linear in the drafts.
 */
export function insertableDrafts(drafts: readonly Draft[], schema: SchemaSpec): Draft[] {
  return new Insertable(schema).blocks(drafts, 1);
}

/** The text of a block as default blocks, one for each block of text in it, for a document that refuses the block itself. */
export function asPlainBlocks(block: Block, schema: SchemaSpec, createId: () => BlockId): Block[] {
  const out: Block[] = [];
  const stack: Block[] = [block];
  while (stack.length > 0) {
    const { content, children, attrs } = stack.pop()!;
    const text = content ? content.map((inline) => (isTextRun(inline) ? inline.text : inline.type === "hard_break" ? " " : wordsOf(inline.attrs))).join("") : children ? "" : wordsOf(attrs);
    if (text.trim() !== "") out.push({ id: createId(), type: schema.defaultBlock, content: [{ text }] });
    for (let i = (children?.length ?? 0) - 1; i >= 0; i--) stack.push(children![i]!);
  }
  return out;
}
