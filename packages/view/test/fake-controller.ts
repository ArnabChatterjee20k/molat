// TEMPORARY: a stand-in for the engine's createEditor until issue 2 (engine core) lands.
// It runs the command names the view calls on a real Doc, well enough for tests and the
// playground. It is not a reference implementation: no schema checks, history is snapshots.
import type {
  Actor,
  Attrs,
  Block,
  BlockId,
  Doc,
  EditorChange,
  EditorController,
  Inline,
  InlineAtom,
  Mark,
  Operation,
  Point,
  Rect,
  Result,
  Selection,
  Transaction,
} from "@molat/engine";
import { isTextRun } from "@molat/engine";

type Unit = { readonly char: string; readonly marks: readonly Mark[] } | { readonly atom: InlineAtom };
type State = { readonly doc: Doc; readonly selection: Selection };
type Outcome = State | string;
type Command = (state: State, args: Readonly<Record<string, unknown>>) => Outcome;

const sameMarks = (a: readonly Mark[] = [], b: readonly Mark[] = []) =>
  a.length === b.length && a.every((m, i) => m.type === b[i]!.type && JSON.stringify(m.attrs ?? {}) === JSON.stringify(b[i]!.attrs ?? {}));

function toUnits(inlines: readonly Inline[] = []): Unit[] {
  const units: Unit[] = [];
  for (const inline of inlines) {
    if (isTextRun(inline)) for (const char of inline.text) for (const unit of char.length === 2 ? [char[0]!, char[1]!] : [char]) units.push({ char: unit, marks: inline.marks ?? [] });
    else units.push({ atom: inline });
  }
  return units;
}

function fromUnits(units: readonly Unit[]): Inline[] {
  const out: Inline[] = [];
  for (const unit of units) {
    if ("atom" in unit) {
      out.push(unit.atom);
      continue;
    }
    const last = out[out.length - 1];
    if (last && isTextRun(last) && sameMarks(last.marks, unit.marks)) {
      out[out.length - 1] = { ...last, text: last.text + unit.char };
    } else {
      out.push(unit.marks.length ? { text: unit.char, marks: unit.marks } : { text: unit.char });
    }
  }
  return out;
}

function isTextBlock(block: Block): boolean {
  return block.content !== undefined || ["paragraph", "heading", "code_block"].includes(block.type);
}

/** Text block ids in document order. */
function textBlockIds(blocks: readonly Block[], out: BlockId[] = []): BlockId[] {
  for (const b of blocks) {
    if (isTextBlock(b)) out.push(b.id);
    else if (b.children) textBlockIds(b.children, out);
  }
  return out;
}

/** Every block id in document order. */
function blockIdsInOrder(blocks: readonly Block[], out: BlockId[] = []): BlockId[] {
  for (const b of blocks) {
    out.push(b.id);
    if (b.children) blockIdsInOrder(b.children, out);
  }
  return out;
}

function findBlock(blocks: readonly Block[], id: BlockId): Block | undefined {
  for (const b of blocks) {
    if (b.id === id) return b;
    const inner = b.children && findBlock(b.children, id);
    if (inner) return inner;
  }
  return undefined;
}

/** Rebuilds only the path to `id`; `fn` returns the replacement blocks (none to remove). */
function mapBlock(blocks: readonly Block[], id: BlockId, fn: (b: Block) => Block[]): readonly Block[] {
  const i = blocks.findIndex((b) => b.id === id);
  if (i >= 0) return [...blocks.slice(0, i), ...fn(blocks[i]!), ...blocks.slice(i + 1)];
  let changed = false;
  const next = blocks.map((b) => {
    if (!b.children) return b;
    const children = mapBlock(b.children, id, fn);
    if (children === b.children) return b;
    changed = true;
    return { ...b, children };
  });
  return changed ? next : blocks;
}

const caret = (p: Point): Selection => ({ kind: "text", anchor: p, head: p });

let idCounter = 0;
const newId = () => `n${(++idCounter).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export class FakeController implements EditorController {
  doc: Doc;
  selection: Selection;
  version = 0;
  /** Set by whoever renders the doc (the view). */
  rectProvider: ((target: Selection | BlockId) => Rect | null) | undefined;
  focusProvider: (() => void) | undefined;
  /** Every command run, for tests that check what the view asked for. */
  readonly calls: { command: string; args?: Readonly<Record<string, unknown>> }[] = [];

  #storedMarks: readonly Mark[] | null = null;
  #undo: State[] = [];
  #redo: State[] = [];
  #listeners = new Set<(change: EditorChange) => void>();
  readonly actor: Actor = { kind: "user", id: "fake" };

  constructor(doc: Doc, selection?: Selection) {
    this.doc = doc;
    const first = textBlockIds(doc.blocks)[0];
    this.selection = selection ?? (first ? caret({ blockId: first, offset: 0 }) : { kind: "blocks", blockIds: [] });
  }

  // ---- Reading --------------------------------------------------------------------------

  #units(doc: Doc, id: BlockId): Unit[] {
    return toUnits(findBlock(doc.blocks, id)?.content);
  }

  #order(a: Point, b: Point): [Point, Point] {
    if (a.blockId === b.blockId) return a.offset <= b.offset ? [a, b] : [b, a];
    const ids = textBlockIds(this.doc.blocks);
    return ids.indexOf(a.blockId) <= ids.indexOf(b.blockId) ? [a, b] : [b, a];
  }

  #marksAt(doc: Doc, p: Point): readonly Mark[] {
    const units = this.#units(doc, p.blockId);
    const unit = units[p.offset - 1] ?? (p.offset === 0 ? units[0] : undefined);
    return unit && "char" in unit ? unit.marks : [];
  }

  activeMarks(): readonly Mark[] {
    if (this.#storedMarks) return this.#storedMarks;
    const sel = this.selection;
    return sel.kind === "text" ? this.#marksAt(this.doc, sel.head) : [];
  }

  isActive(name: string, attrs?: Attrs): boolean {
    const sel = this.selection;
    if (sel.kind !== "text") return false;
    const block = findBlock(this.doc.blocks, sel.head.blockId);
    if (block?.type === name) return !attrs || Object.entries(attrs).every(([k, v]) => block.attrs?.[k] === v);
    const [from, to] = this.#order(sel.anchor, sel.head);
    if (from.blockId === to.blockId && from.offset === to.offset) return this.activeMarks().some((m) => m.type === name);
    const units = this.#rangeUnits(this.doc, from, to).filter((u) => "char" in u);
    return units.length > 0 && units.every((u) => "char" in u && u.marks.some((m) => m.type === name));
  }

  #rangeUnits(doc: Doc, from: Point, to: Point): Unit[] {
    const ids = textBlockIds(doc.blocks);
    const out: Unit[] = [];
    for (let i = ids.indexOf(from.blockId); i <= ids.indexOf(to.blockId) && i >= 0; i++) {
      const units = this.#units(doc, ids[i]!);
      out.push(...units.slice(ids[i] === from.blockId ? from.offset : 0, ids[i] === to.blockId ? to.offset : units.length));
    }
    return out;
  }

  // ---- Editing primitives ---------------------------------------------------------------

  #setUnits(doc: Doc, id: BlockId, units: Unit[]): Doc {
    return { blocks: mapBlock(doc.blocks, id, (b) => [{ ...b, content: fromUnits(units) }]) };
  }

  #deleteRange(doc: Doc, a: Point, b: Point): State {
    const [from, to] = this.#order(a, b);
    if (from.blockId === to.blockId) {
      const units = this.#units(doc, from.blockId);
      units.splice(from.offset, to.offset - from.offset);
      return { doc: this.#setUnits(doc, from.blockId, units), selection: caret(from) };
    }
    const ids = textBlockIds(doc.blocks);
    const head = this.#units(doc, from.blockId).slice(0, from.offset);
    const tail = this.#units(doc, to.blockId).slice(to.offset);
    let next = this.#setUnits(doc, from.blockId, [...head, ...tail]);
    for (const id of ids.slice(ids.indexOf(from.blockId) + 1, ids.indexOf(to.blockId) + 1)) {
      next = { blocks: mapBlock(next.blocks, id, () => []) };
    }
    return { doc: next, selection: caret(from) };
  }

  #collapse(state: State): State {
    const sel = state.selection;
    if (sel.kind === "blocks") {
      // Caret goes to the start of the next text block after the removed ones, else the end of the previous one.
      const order = blockIdsInOrder(state.doc.blocks);
      const removed = new Set(sel.blockIds);
      let doc = state.doc;
      for (const id of sel.blockIds) doc = { blocks: mapBlock(doc.blocks, id, () => []) };
      const remaining = new Set(textBlockIds(doc.blocks));
      const lastIndex = Math.max(...sel.blockIds.map((id) => order.indexOf(id)));
      const next = order.slice(lastIndex + 1).find((id) => remaining.has(id) && !removed.has(id));
      if (next) return { doc, selection: caret({ blockId: next, offset: 0 }) };
      const prev = order.slice(0, lastIndex).reverse().find((id) => remaining.has(id));
      if (prev) return { doc, selection: caret({ blockId: prev, offset: this.#units(doc, prev).length }) };
      const id = newId();
      return { doc: { blocks: [...doc.blocks, { id, type: "paragraph", content: [] }] }, selection: caret({ blockId: id, offset: 0 }) };
    }
    if (sel.anchor.blockId === sel.head.blockId && sel.anchor.offset === sel.head.offset) return state;
    return this.#deleteRange(state.doc, sel.anchor, sel.head);
  }

  /** Like the engine: selected blocks give way to one empty paragraph where the first of them was. */
  #replaceBlocks(state: State): State {
    const sel = state.selection;
    if (sel.kind !== "blocks" || sel.blockIds.length === 0) return state;
    const order = blockIdsInOrder(state.doc.blocks);
    const first = [...sel.blockIds].sort((a, b) => order.indexOf(a) - order.indexOf(b))[0]!;
    const id = newId();
    let doc: Doc = { blocks: mapBlock(state.doc.blocks, first, (b) => [{ id, type: "paragraph", content: [] }, b]) };
    for (const removed of sel.blockIds) doc = { blocks: mapBlock(doc.blocks, removed, () => []) };
    return { doc, selection: caret({ blockId: id, offset: 0 }) };
  }

  #insertUnits(state: State, make: (marks: readonly Mark[]) => Unit[]): Outcome {
    const collapsed = this.#collapse(state);
    if (collapsed.selection.kind !== "text") return "no_text_selection";
    const at = collapsed.selection.head;
    const marks = this.#storedMarks ?? this.#marksAt(collapsed.doc, at);
    const inserted = make(marks);
    const units = this.#units(collapsed.doc, at.blockId);
    units.splice(at.offset, 0, ...inserted);
    return {
      doc: this.#setUnits(collapsed.doc, at.blockId, units),
      selection: caret({ blockId: at.blockId, offset: at.offset + inserted.length }),
    };
  }

  #commands: Readonly<Record<string, Command>> = {
    insertText: (s, { text }) => {
      if (typeof text !== "string" || !text) return "invalid_args";
      // Like the engine: typing replaces selected blocks; a hard break or an atom deletes them first.
      return this.#insertUnits(this.#replaceBlocks(s), (marks) => [...text].flatMap((c) => [...(c.length === 2 ? [c[0]!, c[1]!] : [c])]).map((char) => ({ char, marks })));
    },
    insertHardBreak: (s) => this.#insertUnits(s, () => [{ atom: { type: "hard_break" } }]),
    insertAtom: (s, { type, attrs }) => this.#insertUnits(s, () => [{ atom: { type: String(type), ...(attrs ? { attrs: attrs as Attrs } : {}) } }]),
    replaceSelectedBlocks: (s) => (s.selection.kind === "blocks" ? this.#replaceBlocks(s) : "not_applicable"),
    deleteSelection: (s) => {
      const out = this.#collapse(s);
      return out === s ? "empty_selection" : out;
    },
    deleteBackward: (s) => {
      const out = this.#collapse(s);
      if (out !== s) return out;
      const sel = s.selection as Extract<Selection, { kind: "text" }>;
      const { blockId, offset } = sel.head;
      const units = this.#units(s.doc, blockId);
      if (offset > 0) {
        const prev = units[offset - 1];
        const isPairEnd = prev && "char" in prev && /[\uDC00-\uDFFF]/.test(prev.char) && offset > 1;
        const n = isPairEnd ? 2 : 1;
        return this.#deleteRange(s.doc, { blockId, offset: offset - n }, sel.head);
      }
      const ids = textBlockIds(s.doc.blocks);
      const prevId = ids[ids.indexOf(blockId) - 1];
      if (!prevId) return "at_start";
      const prevLength = this.#units(s.doc, prevId).length;
      return this.#deleteRange(s.doc, { blockId: prevId, offset: prevLength }, sel.head);
    },
    deleteForward: (s) => {
      const out = this.#collapse(s);
      if (out !== s) return out;
      const sel = s.selection as Extract<Selection, { kind: "text" }>;
      const { blockId, offset } = sel.head;
      const units = this.#units(s.doc, blockId);
      if (offset < units.length) {
        const next = units[offset];
        const n = next && "char" in next && /[\uD800-\uDBFF]/.test(next.char) ? 2 : 1;
        return this.#deleteRange(s.doc, sel.head, { blockId, offset: offset + n });
      }
      const ids = textBlockIds(s.doc.blocks);
      const nextId = ids[ids.indexOf(blockId) + 1];
      if (!nextId) return "at_end";
      return this.#deleteRange(s.doc, sel.head, { blockId: nextId, offset: 0 });
    },
    splitBlock: (s) => {
      const c = this.#collapse(s);
      if (c.selection.kind !== "text") return "no_text_selection";
      const at = c.selection.head;
      const units = this.#units(c.doc, at.blockId);
      const id = newId();
      const doc = {
        blocks: mapBlock(c.doc.blocks, at.blockId, (b) => {
          const isHeadingEnd = b.type === "heading" && at.offset === units.length;
          const second: Block = isHeadingEnd
            ? { id, type: "paragraph", content: [] }
            : { id, type: b.type, ...(b.attrs ? { attrs: b.attrs } : {}), content: fromUnits(units.slice(at.offset)) };
          return [{ ...b, content: fromUnits(units.slice(0, at.offset)) }, second];
        }),
      };
      return { doc, selection: caret({ blockId: id, offset: 0 }) };
    },
    toggleMark: (s, { type }) => {
      if (typeof type !== "string") return "invalid_args";
      const sel = s.selection;
      if (sel.kind !== "text") return "no_text_selection";
      const [from, to] = this.#order(sel.anchor, sel.head);
      if (from.blockId === to.blockId && from.offset === to.offset) {
        const active = this.activeMarks();
        this.#pendingStoredMarks = active.some((m) => m.type === type) ? active.filter((m) => m.type !== type) : [...active, { type }];
        return s;
      }
      const isOn = this.isActive(type);
      const ids = textBlockIds(s.doc.blocks);
      let doc = s.doc;
      for (let i = ids.indexOf(from.blockId); i <= ids.indexOf(to.blockId); i++) {
        const id = ids[i]!;
        const units = this.#units(doc, id);
        const start = id === from.blockId ? from.offset : 0;
        const end = id === to.blockId ? to.offset : units.length;
        for (let j = start; j < end; j++) {
          const u = units[j]!;
          if (!("char" in u)) continue;
          const without = u.marks.filter((m) => m.type !== type);
          units[j] = { char: u.char, marks: isOn ? without : [...without, { type }] };
        }
        doc = this.#setUnits(doc, id, units);
      }
      return { doc, selection: sel };
    },
    setBlockType: (s, { type, attrs }) => {
      if (typeof type !== "string" || s.selection.kind !== "text") return "invalid_args";
      const id = s.selection.head.blockId;
      return { doc: { blocks: mapBlock(s.doc.blocks, id, (b) => [{ ...b, type, ...(attrs ? { attrs: attrs as Attrs } : {}) }]) }, selection: s.selection };
    },
    selectAll: (s) => {
      const ids = textBlockIds(s.doc.blocks);
      if (!ids.length) return "empty_doc";
      const last = ids[ids.length - 1]!;
      return { doc: s.doc, selection: { kind: "text", anchor: { blockId: ids[0]!, offset: 0 }, head: { blockId: last, offset: this.#units(s.doc, last).length } } };
    },
    paste: (s, { text }) => {
      if (typeof text !== "string" || !text) return "empty_paste";
      let state: State = s;
      text.replace(/\r\n?/g, "\n").split("\n").forEach((line, i) => {
        if (i > 0) state = this.#commands.splitBlock!(state, {}) as State;
        if (line) state = this.#commands.insertText!(state, { text: line }) as State;
      });
      return state;
    },
    undo: (s) => {
      const prev = this.#undo[this.#undo.length - 1];
      return prev ? { ...prev, isHistory: "undo" } as State : "nothing_to_undo";
    },
    redo: () => {
      const next = this.#redo[this.#redo.length - 1];
      return next ? { ...next, isHistory: "redo" } as State : "nothing_to_redo";
    },
  };

  #pendingStoredMarks: readonly Mark[] | null = null;

  // ---- Controller ------------------------------------------------------------------------

  #evaluate(command: string, args: Readonly<Record<string, unknown>> = {}): Outcome {
    const fn = this.#commands[command];
    if (!fn) return "unknown_command";
    this.#pendingStoredMarks = null;
    return fn({ doc: this.doc, selection: this.selection }, args);
  }

  run(command: string, args?: Readonly<Record<string, unknown>>): Result {
    this.calls.push(args ? { command, args } : { command });
    const out = this.#evaluate(command, args);
    if (typeof out === "string") return { ok: false, error: { code: out, message: `${command} failed: ${out}` } };
    const history = (out as State & { isHistory?: string }).isHistory;
    const state = { doc: out.doc, selection: out.selection };
    if (history === "undo") {
      this.#undo.pop();
      this.#redo.push({ doc: this.doc, selection: this.selection });
    } else if (history === "redo") {
      this.#redo.pop();
      this.#undo.push({ doc: this.doc, selection: this.selection });
    } else if (out.doc !== this.doc) {
      this.#undo.push({ doc: this.doc, selection: this.selection });
      this.#redo = [];
    }
    const stored = this.#pendingStoredMarks;
    this.#commit(state);
    this.#storedMarks = stored;
    return { ok: true, value: undefined };
  }

  can(command: string, args?: Readonly<Record<string, unknown>>): boolean {
    return typeof this.#evaluate(command, args) !== "string";
  }

  apply(transaction: Transaction): Result<Transaction> {
    let doc = this.doc;
    const filled: Operation[] = [];
    for (const op of transaction.ops) {
      if (op.type === "remove_inline") {
        const units = this.#units(doc, op.blockId);
        units.splice(op.offset, op.length);
        doc = this.#setUnits(doc, op.blockId, units);
        filled.push(op);
      } else if (op.type === "insert_inline") {
        const units = this.#units(doc, op.blockId);
        units.splice(op.offset, 0, ...toUnits(op.inlines));
        doc = this.#setUnits(doc, op.blockId, units);
        filled.push(op);
      } else if (op.type === "split_block") {
        const units = this.#units(doc, op.blockId);
        doc = {
          blocks: mapBlock(doc.blocks, op.blockId, (b) => [
            { ...b, content: fromUnits(units.slice(0, op.offset)) },
            { id: op.newBlockId, type: op.newBlockType ?? b.type, content: fromUnits(units.slice(op.offset)) },
          ]),
        };
        filled.push(op);
      } else if (op.type === "merge_block") {
        const into = this.#units(doc, op.intoBlockId);
        const joinOffset = into.length;
        doc = this.#setUnits(doc, op.intoBlockId, [...into, ...this.#units(doc, op.blockId)]);
        doc = { blocks: mapBlock(doc.blocks, op.blockId, () => []) };
        filled.push({ ...op, joinOffset });
      } else if (op.type === "remove_block") {
        doc = { blocks: mapBlock(doc.blocks, op.blockId, () => []) };
        filled.push(op);
      } else {
        return { ok: false, error: { code: "unsupported_op", message: `The fake controller can't apply ${op.type}` } };
      }
    }
    if (doc !== this.doc && transaction.addToHistory !== false) {
      this.#undo.push({ doc: this.doc, selection: this.selection });
      this.#redo = [];
    }
    const applied = { ...transaction, ops: filled };
    this.#commit({ doc, selection: transaction.selectionAfter ?? this.selection }, applied);
    return { ok: true, value: applied };
  }

  #commit(state: State, transaction?: Transaction): void {
    const docChanged = state.doc !== this.doc;
    const selectionChanged = state.selection !== this.selection;
    this.doc = state.doc;
    this.selection = state.selection;
    this.#storedMarks = null;
    this.version++;
    const tr = transaction ?? { ops: [], actor: this.actor, selectionAfter: state.selection };
    for (const listener of this.#listeners) listener({ transaction: tr, docChanged, selectionChanged, actor: tr.actor });
  }

  subscribe(listener: (change: EditorChange) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  rectOf(target: Selection | BlockId): Rect | null {
    return this.rectProvider?.(target) ?? null;
  }

  focus(): void {
    this.focusProvider?.();
  }
}

/** The document as plain text, one line per text block; atoms as "[type]". For assertions. */
export function docText(doc: Doc): string {
  const lines: string[] = [];
  const walk = (blocks: readonly Block[]) => {
    for (const b of blocks) {
      if (isTextBlock(b)) lines.push((b.content ?? []).map((i) => (isTextRun(i) ? i.text : `[${i.type}]`)).join(""));
      else if (b.children) walk(b.children);
    }
  };
  walk(doc.blocks);
  return lines.join("\n");
}

/** A doc of paragraphs with ids p1, p2, … from plain lines. */
export function paragraphs(...lines: string[]): Doc {
  return { blocks: lines.map((text, i) => ({ id: `p${i + 1}`, type: "paragraph", content: text ? [{ text }] : [] })) };
}
