// The real engine for element tests: a headless editor from @molat/engine, with the handles the
// tests read. No view is mounted, so rectOf answers a fixed rectangle (tests replace it) and
// focus is counted.
import { createEditor, type Actor, type Block, type BlockId, type Doc, type Editor, type Mark, type RunOptions, type Selection } from "@molat/engine";

export interface TestEditor extends Editor {
  /** Every `run` call, in order, for assertions. */
  readonly runs: { command: string; args?: Readonly<Record<string, unknown>>; before?: RunOptions["before"] }[];
  /** How many times `focus()` was called. */
  readonly focusCount: number;
  /** Moves the selection, as a click or arrow key would: a selection-only transaction that stays out of history. */
  select(selection: Selection, actor?: Actor): void;
  /** Commands that `can` reports false for and `run` refuses. */
  readonly refused: Set<string>;
  /** Replaces what `rectOf` returns. */
  rectOf: Editor["rectOf"];
}

export interface TestEditorOptions {
  doc?: Doc;
  selection?: Selection;
}

let nextId = 0;
const newId = (): BlockId => `test-${++nextId}`;

export function paragraph(text: string, marks?: readonly Mark[], id: BlockId = newId()): Block {
  return { id, type: "paragraph", content: text ? [{ text, ...(marks ? { marks } : {}) }] : [] };
}

export function caret(blockId: BlockId, offset: number): Selection {
  return { kind: "text", anchor: { blockId, offset }, head: { blockId, offset } };
}

export function range(blockId: BlockId, from: number, to: number): Selection {
  return { kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } };
}

/** An editor over `options.doc` (one empty paragraph by default), with the caret at the start unless `selection` says otherwise. */
export function createTestEditor(options: TestEditorOptions = {}): TestEditor {
  const editor = createEditor({ doc: options.doc ?? { blocks: [paragraph("")] }, ...(options.selection ? { selection: options.selection } : {}) });
  const run = editor.run.bind(editor);
  const can = editor.can.bind(editor);
  const runs: TestEditor["runs"] = [];
  const refused = new Set<string>();
  let focusCount = 0;
  const testEditor = Object.assign(editor, {
    runs,
    refused,
    focusCount: 0,
    run: (command: string, args: Readonly<Record<string, unknown>> = {}, runOptions: RunOptions = {}) => {
      runs.push({ command, args, ...(runOptions.before ? { before: runOptions.before } : {}) });
      if (refused.has(command)) return { ok: false as const, error: { code: "refused", message: "refused" } };
      return run(command, args, runOptions);
    },
    can: (command: string, args?: Readonly<Record<string, unknown>>) => !refused.has(command) && can(command, args),
    rectOf: (): ReturnType<Editor["rectOf"]> => ({ x: 100, y: 100, width: 80, height: 20 }),
    focus: () => {
      focusCount++;
    },
    select: (next: Selection, actor: Actor = editor.actor) => {
      const result = editor.apply({ ops: [], actor, selectionAfter: next, addToHistory: false });
      if (!result.ok) throw new Error(result.error.message);
    },
  });
  Object.defineProperty(testEditor, "focusCount", { get: () => focusCount });
  return testEditor;
}
