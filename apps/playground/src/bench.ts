// A large document in the real view, with timing handles for the keystroke benchmark (bench/keystroke.bench.ts).
// Timing is opt-in and lives in this page only: the view and engine carry no timing code.
import { createEditor, isTextRun, type Block, type Editor } from "@molat/engine";
import { mountView, type EditorView, type InputMode } from "@molat/view";
import { buildBenchDoc, buildManyBlocksDoc } from "./bench-doc.ts";

interface BenchHandles {
  readonly wordCount: number;
  readonly blockCount: number;
  readonly inputMode: string;
  readonly middleParagraphId: string;
  readonly endParagraphId: string;
  /**
   * Milliseconds spent building the document value, creating the editor and mounting the view (which
   * renders the whole document to the DOM). `paintedAt` is when the page was first painted with it,
   * counted from the start of navigation; it is 0 until that happens. `blocksDrawnAtPaint` is how
   * many block elements the editor held then (a large document draws the rest later, #515).
   */
  readonly mount: { buildDoc: number; createEditor: number; mountView: number; paintedAt: number; blocksDrawnAtPaint: number };
  /** Milliseconds from each input event (keydown, beforeinput or EditContext textupdate) to the end of the render it caused. */
  readonly samples: number[];
  clearSamples(): void;
  /** Focuses the view and puts the caret in the middle of a paragraph. */
  placeCaret(blockId: string): void;
  readonly view: EditorView;
  readonly editor: Editor;
  textLength(blockId: string): number;
}

declare global {
  interface Window {
    bench: BenchHandles;
  }
}

const params = new URLSearchParams(location.search);
const input = (params.get("input") as InputMode | null) ?? "auto";
const targetWords = Number(params.get("words") ?? 200_000);

const builtAt = performance.now();
// `blocks=N` builds N one-word paragraphs instead (the first-render benchmark, #181).
// Anything but a whole number of at least 1 means the word document.
const manyBlocks = Math.floor(Number(params.get("blocks") ?? 0)) || 0;
const built = manyBlocks > 0 ? buildManyBlocksDoc(manyBlocks) : buildBenchDoc(targetWords);
const createdAt = performance.now();
const editor = createEditor({ doc: built.doc });
const mountedAt = performance.now();

// The start of an input is the latest of keydown, beforeinput and textupdate: typing in EditContext only
// has the first and last, Enter and Backspace there are handled in keydown. The end is the view's render,
// which runs in the first change listener, so ours (added after it) hears the change when it is done.
let inputStartedAt: number | null = null;
const samples: number[] = [];
const markStart = () => {
  inputStartedAt = performance.now();
};
const root = document.getElementById("editor")!;
root.addEventListener("keydown", markStart, { capture: true });
root.addEventListener("beforeinput", markStart, { capture: true });
// EditContext (Chromium) isn't in TypeScript's DOM lib. Its typing arrives as a textupdate on the
// EditContext itself, which only the view can reach, so its listener is wrapped as the view adds it.
const editContextClass = (window as unknown as { EditContext?: { prototype: EventTarget } }).EditContext;
if (editContextClass) {
  const nativeAddEventListener = EventTarget.prototype.addEventListener;
  editContextClass.prototype.addEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
    if (type !== "textupdate" || !listener) return nativeAddEventListener.call(this, type, listener, options);
    const timed = (event: Event) => {
      markStart();
      if (typeof listener === "function") listener.call(this, event);
      else listener.handleEvent(event);
    };
    return nativeAddEventListener.call(this, type, timed, options);
  };
}

const view = mountView(root, editor, { input, schema: editor.schema.spec });
const viewMountedAt = performance.now();
editor.subscribe(() => {
  if (inputStartedAt === null) return;
  samples.push(performance.now() - inputStartedAt);
  inputStartedAt = null;
});

const blocksById = new Map<string, Block>();
const pending: Block[] = [...built.doc.blocks];
while (pending.length > 0) {
  const block = pending.pop()!;
  blocksById.set(block.id, block);
  if (block.children) pending.push(...block.children);
}
const textLength = (blockId: string): number => (blocksById.get(blockId)?.content ?? []).reduce((sum, inline) => sum + (isTextRun(inline) ? inline.text.length : 1), 0);

const handles: BenchHandles = {
  wordCount: built.wordCount,
  blockCount: built.blockCount,
  inputMode: view.inputMode,
  middleParagraphId: built.middleParagraphId,
  endParagraphId: built.endParagraphId,
  mount: { buildDoc: createdAt - builtAt, createEditor: mountedAt - createdAt, mountView: viewMountedAt - mountedAt, paintedAt: 0, blocksDrawnAtPaint: 0 },
  samples,
  clearSamples: () => {
    samples.length = 0;
  },
  placeCaret(blockId: string) {
    view.focus();
    // The selection first: a large document draws a block once the selection is in it.
    const point = { blockId, offset: Math.floor(textLength(blockId) / 2) };
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point }, addToHistory: false });
    document.querySelector(`[data-block-id="${blockId}"]`)?.scrollIntoView({ block: "center" });
  },
  view,
  editor,
  textLength,
};
window.bench = handles;
// The first frame's blocks are counted in its animation frame, before anything later is drawn.
requestAnimationFrame(() => {
  handles.mount.blocksDrawnAtPaint = root.querySelectorAll("[data-block-id]").length;
  requestAnimationFrame(() => (handles.mount.paintedAt = performance.now()));
});
