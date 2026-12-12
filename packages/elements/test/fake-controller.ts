// A small stand-in for the real editor, for tests and the demo.
// It keeps a flat list of text blocks and implements just enough of the
// commands the elements call. The real engine lives in @molat/engine.
import type {
  Actor,
  Attrs,
  Block,
  BlockId,
  Doc,
  EditorChange,
  EditorController,
  Inline,
  Mark,
  Operation,
  Rect,
  Result,
  Selection,
  TextRun,
  Transaction,
} from "@molat/engine";
import { isTextRun } from "@molat/engine";

export interface FakeController extends EditorController {
  /** Every `run` call, in order, for assertions. */
  readonly runs: { command: string; args?: Readonly<Record<string, unknown>> }[];
  /** How many times `focus()` was called. */
  readonly focusCount: number;
  /** Moves the selection, as a click or arrow key would, and notifies subscribers. */
  select(selection: Selection, actor?: Actor): void;
  /** Commands `can` reports false for. */
  readonly refused: Set<string>;
  /** Replaces what `rectOf` returns. */
  rectOf: EditorController["rectOf"];
}

export interface FakeControllerOptions {
  doc?: Doc;
  selection?: Selection;
}

const user: Actor = { kind: "user", id: "me" };

let nextId = 0;
const newId = (): BlockId => `fake-${++nextId}`;

export function paragraph(text: string, marks?: readonly Mark[], id: BlockId = newId()): Block {
  return { id, type: "paragraph", content: text ? [{ text, ...(marks ? { marks } : {}) }] : [] };
}

export function caret(blockId: BlockId, offset: number): Selection {
  return { kind: "text", anchor: { blockId, offset }, head: { blockId, offset } };
}

export function range(blockId: BlockId, from: number, to: number): Selection {
  return { kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } };
}

export function createFakeController(options: FakeControllerOptions = {}): FakeController {
  let doc: Doc = options.doc ?? { blocks: [paragraph("")] };
  let selection: Selection = options.selection ?? caret(doc.blocks[0]!.id, 0);
  let version = 0;
  const listeners = new Set<(change: EditorChange) => void>();
  const undoStack: { doc: Doc; selection: Selection }[] = [];
  const redoStack: { doc: Doc; selection: Selection }[] = [];
  const runs: FakeController["runs"] = [];
  const refused = new Set<string>();
  let focusCount = 0;

  const findBlock = (id: BlockId) => doc.blocks.find((block) => block.id === id);
  const textRange = () => {
    if (selection.kind !== "text" || selection.anchor.blockId !== selection.head.blockId) return null;
    const from = Math.min(selection.anchor.offset, selection.head.offset);
    const to = Math.max(selection.anchor.offset, selection.head.offset);
    return { blockId: selection.head.blockId, from, to };
  };

  function commit(ops: Operation[], selectionAfter: Selection, actor: Actor = user, addToHistory = true): Result<Transaction> {
    const before = { doc, selection };
    for (const op of ops) doc = applyOperation(doc, op);
    const docChanged = ops.length > 0;
    const selectionChanged = !sameSelection(selection, selectionAfter);
    selection = selectionAfter;
    if (docChanged && addToHistory) {
      undoStack.push(before);
      redoStack.length = 0;
    }
    version++;
    const transaction: Transaction = { ops, actor, selectionBefore: before.selection, selectionAfter };
    for (const listener of [...listeners]) listener({ transaction, docChanged, selectionChanged, actor });
    return { ok: true, value: transaction };
  }

  function marksAt(blockId: BlockId, from: number, to: number): Mark[][] {
    const block = findBlock(blockId);
    const result: Mark[][] = [];
    let offset = 0;
    for (const inline of block?.content ?? []) {
      const length = isTextRun(inline) ? inline.text.length : 1;
      if (offset + length > from && offset < to) result.push([...(inline.marks ?? [])]);
      offset += length;
    }
    return result;
  }

  function markIsActive(type: string): boolean {
    const r = textRange();
    if (!r) return false;
    if (r.from === r.to) return controller.activeMarks().some((mark) => mark.type === type);
    const runs = marksAt(r.blockId, r.from, r.to);
    return runs.length > 0 && runs.every((marks) => marks.some((mark) => mark.type === type));
  }

  function currentBlock(): Block | undefined {
    const id = selection.kind === "text" ? selection.head.blockId : selection.blockIds[0];
    return id === undefined ? undefined : findBlock(id);
  }

  const commands: Record<string, (args: Readonly<Record<string, unknown>>) => Result<unknown>> = {
    toggleMark: ({ type }) => {
      const r = textRange();
      if (!r || r.from === r.to) return fail("empty_selection");
      const op: Operation = markIsActive(String(type))
        ? { type: "remove_mark", blockId: r.blockId, from: r.from, to: r.to, markType: String(type) }
        : { type: "add_mark", blockId: r.blockId, from: r.from, to: r.to, mark: { type: String(type) } };
      return commit([op], selection);
    },
    setMark: ({ type, attrs }) => {
      const r = textRange();
      if (!r || r.from === r.to) return fail("empty_selection");
      const mark: Mark = { type: String(type), attrs: attrs as Attrs };
      return commit(
        [
          { type: "remove_mark", blockId: r.blockId, from: r.from, to: r.to, markType: mark.type },
          { type: "add_mark", blockId: r.blockId, from: r.from, to: r.to, mark },
        ],
        selection,
      );
    },
    removeMark: ({ type }) => {
      const r = textRange();
      if (!r) return fail("empty_selection");
      const block = findBlock(r.blockId);
      // A caret inside a link removes the whole link around it.
      const span = r.from === r.to ? markSpan(block, String(type), r.from) : { from: r.from, to: r.to };
      if (!span) return fail("mark_not_found");
      return commit([{ type: "remove_mark", blockId: r.blockId, ...span, markType: String(type) }], selection);
    },
    setBlockType: ({ type, attrs }) => {
      const block = currentBlock();
      if (!block) return fail("block_not_found");
      return commit(
        [{ type: "set_block", blockId: block.id, blockType: String(type), attrs: (attrs as Attrs | undefined) ?? {} }],
        selection,
      );
    },
    toggleList: ({ type }) => {
      const block = currentBlock();
      if (!block) return fail("block_not_found");
      // The fake keeps blocks flat: a list item is a block of the list's type.
      const blockType = block.type === type ? "paragraph" : String(type);
      return commit([{ type: "set_block", blockId: block.id, blockType, attrs: {} }], selection);
    },
    insertBlock: ({ type, attrs }) => {
      const block = currentBlock();
      const index = block ? doc.blocks.indexOf(block) + 1 : doc.blocks.length;
      const inserted: Block = { id: newId(), type: String(type), ...(attrs ? { attrs: attrs as Attrs } : {}) };
      const after = paragraph("");
      return commit(
        [
          { type: "insert_block", parentId: null, index, block: inserted },
          { type: "insert_block", parentId: null, index: index + 1, block: after },
        ],
        caret(after.id, 0),
      );
    },
    insertText: ({ text }) => {
      if (selection.kind !== "text") return fail("no_caret");
      const r = textRange();
      if (!r) return fail("multi_block_selection");
      const ops: Operation[] = [];
      if (r.to > r.from) ops.push({ type: "remove_inline", blockId: r.blockId, offset: r.from, length: r.to - r.from });
      const marks = controller.activeMarks();
      ops.push({
        type: "insert_inline",
        blockId: r.blockId,
        offset: r.from,
        inlines: [{ text: String(text), ...(marks.length ? { marks } : {}) }],
      });
      return commit(ops, caret(r.blockId, r.from + String(text).length));
    },
    undo: () => {
      const previous = undoStack.pop();
      if (!previous) return fail("nothing_to_undo");
      redoStack.push({ doc, selection });
      return restore(previous);
    },
    redo: () => {
      const next = redoStack.pop();
      if (!next) return fail("nothing_to_redo");
      undoStack.push({ doc, selection });
      return restore(next);
    },
  };

  function restore(state: { doc: Doc; selection: Selection }): Result<unknown> {
    doc = state.doc;
    const selectionChanged = !sameSelection(selection, state.selection);
    selection = state.selection;
    version++;
    const transaction: Transaction = { ops: [], actor: user, addToHistory: false };
    for (const listener of [...listeners]) listener({ transaction, docChanged: true, selectionChanged, actor: user });
    return ok;
  }

  const controller: FakeController = {
    get doc() {
      return doc;
    },
    get selection() {
      return selection;
    },
    get version() {
      return version;
    },
    get runs() {
      return runs;
    },
    get focusCount() {
      return focusCount;
    },
    refused,
    run(command, args = {}) {
      runs.push({ command, args });
      if (refused.has(command)) return fail("refused");
      const implementation = commands[command];
      if (!implementation) return fail("unknown_command");
      const result = implementation(args);
      return result.ok ? ok : result;
    },
    can(command) {
      if (refused.has(command)) return false;
      if (command === "undo") return undoStack.length > 0;
      if (command === "redo") return redoStack.length > 0;
      return command in commands;
    },
    isActive(name, attrs) {
      const block = currentBlock();
      if (block && block.type === name) {
        return Object.entries(attrs ?? {}).every(([key, value]) => block.attrs?.[key] === value);
      }
      return markIsActive(name);
    },
    activeMarks() {
      if (selection.kind !== "text") return [];
      const { blockId, offset } = selection.head;
      // Typed text takes the marks of the character before the caret.
      const marks = marksAt(blockId, Math.max(0, offset - 1), Math.max(1, offset));
      return marks.at(-1) ?? [];
    },
    apply(transaction) {
      return commit([...transaction.ops], transaction.selectionAfter ?? selection, transaction.actor, transaction.addToHistory ?? true);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    rectOf: (): Rect | null => ({ x: 100, y: 100, width: 80, height: 20 }),
    focus() {
      focusCount++;
    },
    select(next, actor = user) {
      commit([], next, actor);
    },
  };
  return controller;
}

const ok: Result = { ok: true, value: undefined };
const fail = (code: string): Result<never> => ({ ok: false, error: { code, message: code } });

function sameSelection(a: Selection, b: Selection): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function markSpan(block: Block | undefined, type: string, at: number): { from: number; to: number } | null {
  let offset = 0;
  let span: { from: number; to: number } | null = null;
  for (const inline of block?.content ?? []) {
    const length = isTextRun(inline) ? inline.text.length : 1;
    const hasMark = inline.marks?.some((mark) => mark.type === type) ?? false;
    if (hasMark && span && span.to === offset) span.to = offset + length;
    else if (hasMark) span = { from: offset, to: offset + length };
    else if (span && span.to <= at) span = null;
    else if (span) break;
    offset += length;
  }
  return span && span.from <= at && at <= span.to ? span : null;
}

function applyOperation(doc: Doc, op: Operation): Doc {
  switch (op.type) {
    case "insert_block": {
      const blocks = [...doc.blocks];
      blocks.splice(op.index, 0, op.block);
      return { blocks };
    }
    case "remove_block":
      return { blocks: doc.blocks.filter((block) => block.id !== op.blockId) };
    case "set_block":
      return mapBlock(doc, op.blockId, (block) => ({
        ...block,
        type: op.blockType ?? block.type,
        ...(op.attrs ? { attrs: op.attrs } : {}),
      }));
    case "insert_inline":
      return mapBlock(doc, op.blockId, (block) => {
        const chars = toChars(block.content ?? []);
        chars.splice(op.offset, 0, ...toChars(op.inlines));
        return { ...block, content: fromChars(chars) };
      });
    case "remove_inline":
      return mapBlock(doc, op.blockId, (block) => {
        const chars = toChars(block.content ?? []);
        chars.splice(op.offset, op.length);
        return { ...block, content: fromChars(chars) };
      });
    case "add_mark":
    case "remove_mark":
      return mapBlock(doc, op.blockId, (block) => {
        const chars = toChars(block.content ?? []).map((char, index) => {
          if (index < op.from || index >= op.to) return char;
          const kept = (char.marks ?? []).filter((mark) => mark.type !== (op.type === "add_mark" ? op.mark.type : op.markType));
          return { ...char, marks: op.type === "add_mark" ? [...kept, op.mark] : kept };
        });
        return { ...block, content: fromChars(chars) };
      });
    default:
      throw new Error(`The fake controller doesn't apply ${op.type}`);
  }
}

function mapBlock(doc: Doc, id: BlockId, change: (block: Block) => Block): Doc {
  return { blocks: doc.blocks.map((block) => (block.id === id ? change(block) : block)) };
}

// One entry per inline unit, so offsets map straight to indexes.
function toChars(inlines: readonly Inline[]): Inline[] {
  return inlines.flatMap((inline): Inline[] =>
    isTextRun(inline) ? [...splitUnits(inline.text)].map((text) => ({ ...inline, text })) : [inline],
  );
}

function* splitUnits(text: string) {
  for (let index = 0; index < text.length; index++) yield text[index]!;
}

function fromChars(chars: readonly Inline[]): Inline[] {
  const result: Inline[] = [];
  for (const char of chars) {
    const last = result.at(-1);
    if (last && isTextRun(last) && isTextRun(char) && sameMarks(last.marks, char.marks)) {
      result[result.length - 1] = { ...last, text: last.text + char.text } as TextRun;
    } else {
      result.push(stripEmptyMarks(char));
    }
  }
  return result;
}

function stripEmptyMarks(inline: Inline): Inline {
  if (inline.marks && inline.marks.length === 0) {
    const { marks: _marks, ...rest } = inline;
    return rest;
  }
  return inline;
}

function sameMarks(a: readonly Mark[] = [], b: readonly Mark[] = []): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
