// The real engine for view tests: a headless editor from @molat/engine, with the handles the
// tests read. The view measures and focuses, so rectOf and focus go to the mounted view.
import { createEditor, isTextRun, type Block, type Doc, type Editor, type RunOptions, type Selection } from "@molat/engine";
import type { EditorView } from "../src/index.ts";

/** A command the view ran, as the tests read it. */
export interface CommandCall {
  readonly command: string;
  readonly args?: Readonly<Record<string, unknown>>;
}

export interface TestEditor extends Editor {
  /** Every command run, in order. */
  readonly calls: CommandCall[];
  /** The mounted view that answers rectOf and focus; set it after mountView. */
  view: EditorView | undefined;
  /** Moves the selection the way a click would: a selection-only transaction that stays out of history. */
  select(selection: Selection): void;
}

/** An editor over `doc`, with the caret at `selection` (the start of the document by default). */
export function createTestEditor(doc: Doc, selection?: Selection): TestEditor {
  const editor = createEditor({ doc, ...(selection ? { selection } : {}) });
  const run = editor.run.bind(editor);
  const calls: CommandCall[] = [];
  const testEditor: TestEditor = Object.assign(editor, {
    calls,
    view: undefined as EditorView | undefined,
    run: (command: string, args?: Readonly<Record<string, unknown>>, options?: RunOptions) => {
      calls.push(args ? { command, args } : { command });
      return run(command, args, options);
    },
    rectOf: (target: Parameters<Editor["rectOf"]>[0]) => testEditor.view?.rectOf(target) ?? null,
    focus: () => testEditor.view?.focus(),
    select: (next: Selection) => {
      const result = editor.apply({ ops: [], actor: editor.actor, selectionAfter: next, addToHistory: false });
      if (!result.ok) throw new Error(result.error.message);
    },
  });
  return testEditor;
}

/** The document as plain text, one line per text block; atoms as "[type]". For assertions. */
export function docText(doc: Doc): string {
  const lines: string[] = [];
  const pending: Block[] = [...doc.blocks].reverse();
  while (pending.length > 0) {
    const block = pending.pop()!;
    const isTextBlock = block.content !== undefined || ["paragraph", "heading", "code_block"].includes(block.type);
    if (isTextBlock) lines.push((block.content ?? []).map((inline) => (isTextRun(inline) ? inline.text : `[${inline.type}]`)).join(""));
    else if (block.children) pending.push(...[...block.children].reverse());
  }
  return lines.join("\n");
}

/** A doc of paragraphs with ids p1, p2, … from plain lines. */
export function paragraphs(...lines: string[]): Doc {
  return { blocks: lines.map((text, i) => ({ id: `p${i + 1}`, type: "paragraph", content: text ? [{ text }] : [] })) };
}
