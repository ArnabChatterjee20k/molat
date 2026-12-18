// TEMPORARY: a minimal, test-only operation applier for plain Docs. It stands in for the engine's
// `applyOperation` (issue 2) and will be replaced by it once the engine runtime lands.
import { MAX_BLOCK_DEPTH, type Attrs, type Block, type BlockId, type BlockSuggestion, type Doc, type Inline, type InlineAtom, type Mark, type Operation, type SchemaSpec } from "@molat/engine";

type Extra = NonNullable<Block["extra"]>;
type Unit = { readonly char: string; marks: Mark[]; extra?: Extra } | { readonly atom: Omit<InlineAtom, "marks">; marks: Mark[]; extra?: Extra };

interface MutableBlock {
  id: BlockId;
  type: string;
  attrs?: Attrs;
  extra?: Extra;
  suggestion?: BlockSuggestion;
  content?: Unit[];
  children?: MutableBlock[];
}

export function applyOperations(doc: Doc, ops: readonly Operation[], schema: SchemaSpec): Doc {
  const root = doc.blocks.map(toMutable);
  for (const op of ops) {
    applyOne(root, op, schema);
    // The engine refuses an insert or move that nests blocks deeper than this, one op at a time.
    if ((op.type === "insert_block" || op.type === "move_block") && heightOf(root) > MAX_BLOCK_DEPTH) {
      throw new Error(`too_deep: ${op.type} of "${op.type === "insert_block" ? op.block.id : op.blockId}" nests blocks past ${MAX_BLOCK_DEPTH} levels`);
    }
  }
  return canonicalDoc({ blocks: root.map(toBlock) });
}

/** How many levels of blocks there are. Iterative, so a broken binding cannot overflow the stack here. */
function heightOf(root: readonly MutableBlock[]): number {
  let height = 0;
  const stack: [readonly MutableBlock[], number][] = [[root, 1]];
  while (stack.length > 0) {
    const [blocks, level] = stack.pop()!;
    for (const block of blocks) {
      height = Math.max(height, level);
      if (block.children) stack.push([block.children, level + 1]);
    }
  }
  return height;
}

function applyOne(root: MutableBlock[], op: Operation, schema: SchemaSpec): void {
  switch (op.type) {
    case "insert_inline": {
      const block = find(root, op.blockId).block;
      within(op, op.offset, textOf(block).length);
      block.content!.splice(op.offset, 0, ...toUnits(op.inlines));
      return;
    }
    case "remove_inline":
      const content = textOf(find(root, op.blockId).block);
      within(op, op.offset + op.length, content.length);
      content.splice(op.offset, op.length);
      return;
    case "add_mark": {
      const overlaps = schema.marks[op.mark.type]?.allowsOverlap === true;
      const conflicts = (type: string): boolean =>
        type !== op.mark.type &&
        ((schema.marks[op.mark.type]?.excludes ?? []).includes(type) || (schema.marks[type]?.excludes ?? []).includes(op.mark.type));
      const content = textOf(find(root, op.blockId).block);
      within(op, op.to, content.length);
      for (const unit of content.slice(op.from, op.to)) {
        // As the engine: a mark with the same type and attrs stays as it is, with its extra.
        const same = unit.marks.find((mark) => mark.type === op.mark.type && sameAttrs(mark.attrs, op.mark.attrs));
        unit.marks = unit.marks.filter((mark) => mark !== same && !conflicts(mark.type) && (mark.type !== op.mark.type || (overlaps && !sameAttrs(mark.attrs, op.mark.attrs))));
        unit.marks.push(same ?? cleanMark(op.mark));
      }
      return;
    }
    case "remove_mark": {
      const content = textOf(find(root, op.blockId).block);
      within(op, op.to, content.length);
      for (const unit of content.slice(op.from, op.to)) {
        unit.marks = unit.marks.filter((mark) => mark.type !== op.markType || (op.attrs !== undefined && !sameAttrs(mark.attrs, op.attrs)));
      }
      return;
    }
    case "insert_block": {
      const list = childrenOf(root, op.parentId);
      within(op, op.index, list.length);
      list.splice(op.index, 0, toMutable(op.block));
      return;
    }
    case "remove_block": {
      const { list, index } = find(root, op.blockId);
      list.splice(index, 1);
      return;
    }
    case "move_block": {
      const { list, index, block } = find(root, op.blockId);
      list.splice(index, 1);
      const target = childrenOf(root, op.parentId);
      within(op, op.index, target.length);
      target.splice(op.index, 0, block);
      return;
    }
    case "set_block": {
      const { block } = find(root, op.blockId);
      if (op.blockType !== undefined) block.type = op.blockType;
      if (op.attrs !== undefined) block.attrs = op.attrs;
      // As the engine: null clears the suggestion, omitted leaves it.
      if (op.suggestion === null) delete block.suggestion;
      else if (op.suggestion !== undefined) block.suggestion = op.suggestion;
      return;
    }
    case "split_block": {
      const { list, index, block } = find(root, op.blockId);
      within(op, op.offset, textOf(block).length);
      const tail = block.content!.splice(op.offset);
      const attrs = op.newBlockAttrs !== undefined ? op.newBlockAttrs : block.attrs;
      list.splice(index + 1, 0, { id: op.newBlockId, type: op.newBlockType ?? block.type, ...(attrs ? { attrs } : {}), ...(hasKeys(op.newBlockExtra) ? { extra: op.newBlockExtra } : {}), content: tail });
      return;
    }
    case "merge_block": {
      const { list, index, block } = find(root, op.blockId);
      find(root, op.intoBlockId).block.content!.push(...block.content!);
      list.splice(index, 1);
      return;
    }
  }
}

/** Throws when an offset or index is past the end: a real engine rejects such an op. */
function within(op: Operation, position: number, length: number): void {
  if (!Number.isInteger(position) || position < 0 || position > length) {
    throw new Error(`reference applier: ${op.type} reaches ${position}, past the end (${length}): ${JSON.stringify(op)}`);
  }
}

function textOf(block: MutableBlock): Unit[] {
  if (block.content === undefined) throw new Error(`reference applier: block ${block.id} has no text`);
  return block.content;
}

function find(root: MutableBlock[], id: BlockId): { list: MutableBlock[]; index: number; block: MutableBlock } {
  const search = (list: MutableBlock[]): { list: MutableBlock[]; index: number; block: MutableBlock } | undefined => {
    for (let index = 0; index < list.length; index++) {
      const block = list[index]!;
      if (block.id === id) return { list, index, block };
      const found = block.children ? search(block.children) : undefined;
      if (found) return found;
    }
    return undefined;
  };
  const found = search(root);
  if (!found) throw new Error(`reference applier: block ${id} not found`);
  return found;
}

function childrenOf(root: MutableBlock[], parentId: BlockId | null): MutableBlock[] {
  return parentId === null ? root : find(root, parentId).block.children!;
}

function toMutable(block: Block): MutableBlock {
  return {
    id: block.id,
    type: block.type,
    ...(block.attrs ? { attrs: block.attrs } : {}),
    ...(block.extra ? { extra: block.extra } : {}),
    ...(block.suggestion ? { suggestion: block.suggestion } : {}),
    ...(block.content ? { content: toUnits(block.content) } : {}),
    ...(block.children ? { children: block.children.map(toMutable) } : {}),
  };
}

function toBlock(block: MutableBlock): Block {
  return {
    id: block.id,
    type: block.type,
    ...(block.attrs ? { attrs: block.attrs } : {}),
    ...(block.extra ? { extra: block.extra } : {}),
    ...(block.suggestion ? { suggestion: block.suggestion } : {}),
    ...(block.content ? { content: fromUnits(block.content) } : {}),
    ...(block.children ? { children: block.children.map(toBlock) } : {}),
  };
}

function toUnits(inlines: readonly Inline[]): Unit[] {
  const units: Unit[] = [];
  for (const inline of inlines) {
    const marks = (inline.marks ?? []).map(cleanMark);
    const extra = inline.extra ? { extra: inline.extra } : {};
    if ("text" in inline && typeof inline.text === "string") for (const char of inline.text.split("")) units.push({ char, marks: [...marks], ...extra });
    else {
      const atom = inline as InlineAtom;
      units.push({ atom: { type: atom.type, ...(atom.attrs ? { attrs: atom.attrs } : {}) }, marks, ...extra });
    }
  }
  return units;
}

function fromUnits(units: readonly Unit[]): Inline[] {
  return units.map((unit) => {
    const extra = unit.extra ? { extra: unit.extra } : {};
    return "char" in unit ? { text: unit.char, marks: unit.marks, ...extra } : { ...unit.atom, marks: unit.marks, ...extra };
  });
}

function cleanMark(mark: Mark): Mark {
  return {
    type: mark.type,
    ...(mark.attrs && Object.keys(mark.attrs).length > 0 ? { attrs: mark.attrs } : {}),
    ...(hasKeys(mark.extra) ? { extra: mark.extra } : {}),
  };
}

function hasKeys(value: object | undefined): value is Extra {
  return value !== undefined && Object.keys(value).length > 0;
}

function sameAttrs(a: Attrs | undefined, b: Attrs | undefined): boolean {
  return canonicalJson(a ?? {}) === canonicalJson(b ?? {});
}

// ---- Canonical form: the one shape two equal documents always have ------------------------

export function canonicalDoc(doc: Doc): Doc {
  return { blocks: doc.blocks.map(canonicalBlock) };
}

function canonicalBlock(block: Block): Block {
  const attrs = block.attrs && Object.keys(block.attrs).length > 0 ? block.attrs : undefined;
  return {
    id: block.id,
    type: block.type,
    ...(attrs ? { attrs: JSON.parse(canonicalJson(attrs)) as Attrs } : {}),
    ...(hasKeys(block.extra) ? { extra: JSON.parse(canonicalJson(block.extra)) as Extra } : {}),
    ...(block.suggestion ? { suggestion: JSON.parse(canonicalJson(block.suggestion)) as BlockSuggestion } : {}),
    ...(block.content ? { content: canonicalInlines(block.content) } : {}),
    ...(block.children ? { children: block.children.map(canonicalBlock) } : {}),
  };
}

function canonicalInlines(inlines: readonly Inline[]): Inline[] {
  const result: Inline[] = [];
  for (const inline of inlines) {
    const marks = [...(inline.marks ?? [])].map(cleanMark).sort((a, b) => {
      const left = a.type + "\u0000" + canonicalJson(a.attrs ?? {}) + "\u0000" + canonicalJson(a.extra ?? {});
      const right = b.type + "\u0000" + canonicalJson(b.attrs ?? {}) + "\u0000" + canonicalJson(b.extra ?? {});
      return left < right ? -1 : left > right ? 1 : 0;
    });
    const withMarks = marks.length > 0 ? { marks } : {};
    const extra = hasKeys(inline.extra) ? (JSON.parse(canonicalJson(inline.extra)) as Extra) : undefined;
    const withExtra = extra ? { extra } : {};
    if ("text" in inline && typeof inline.text === "string") {
      if (inline.text.length === 0) continue;
      const last = result[result.length - 1];
      if (last && "text" in last && canonicalJson(last.marks ?? []) === canonicalJson(marks) && canonicalJson(last.extra ?? {}) === canonicalJson(extra ?? {})) {
        result[result.length - 1] = { text: last.text + inline.text, ...withMarks, ...withExtra };
      } else result.push({ text: inline.text, ...withMarks, ...withExtra });
    } else {
      const atom = inline as InlineAtom;
      result.push({ type: atom.type, ...(atom.attrs && Object.keys(atom.attrs).length > 0 ? { attrs: atom.attrs } : {}), ...withMarks, ...withExtra });
    }
  }
  return result;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
}
