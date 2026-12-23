// The demo's agent: what it writes is scripted, but it writes through its own editor, as any agent would.
import { contentLength, findBlock } from "@molat/engine";
import type { BlockId, Editor } from "@molat/engine";
import { appendTask } from "./launch-plan.ts";

type Step = { readonly text: string } & ({ readonly kind: "task"; readonly taskId: BlockId; readonly paragraphId: BlockId } | { readonly kind: "sentence"; readonly blockId: BlockId });

const steps: readonly Step[] = [
  { kind: "task", taskId: "t2", paragraphId: "p3", text: "Two people can edit the same paragraph" },
  { kind: "task", taskId: "t3", paragraphId: "p4", text: "Agents edit blocks by id, with their own undo" },
  { kind: "sentence", blockId: "p1", text: " Each step has an owner and a date." },
];

/** Ticks the agent waits before its first step, and between steps. */
const FIRST_PAUSE = 12;
const PAUSE = 24;

export type AgentStatus = "thinking" | "typing" | "done";

export class ScriptedAgent {
  readonly #editor: Editor;
  #step = 0;
  #pause = FIRST_PAUSE;
  /** What is being typed: the text left, and the block the agent's caret was last in. */
  #typing: { readonly left: string; readonly blockId: BlockId } | null = null;

  constructor(editor: Editor) {
    this.#editor = editor;
  }

  get status(): AgentStatus {
    if (this.#typing) return "typing";
    return this.#step < steps.length ? "thinking" : "done";
  }

  /** Does the agent's next bit of work: waits, starts a step, or types one character. */
  tick(): void {
    if (this.#pause > 0) {
      this.#pause--;
      return;
    }
    const step = steps[this.#step];
    if (!step) return;
    if (!this.#typing && !this.#start(step)) return this.#finish();
    this.#type(1);
  }

  /** Does everything that is left at once, for a visitor who prefers reduced motion. */
  finishNow(): void {
    this.#pause = 0;
    for (let step = steps[this.#step]; step; step = steps[this.#step]) {
      if (this.#typing || this.#start(step)) this.#type(step.text.length);
      else this.#finish();
    }
  }

  /** Puts the agent's caret where the step's text goes. False when that place is gone. */
  #start(step: Step): boolean {
    if (step.kind === "task") {
      this.#typing = { left: step.text, blockId: step.paragraphId };
      return appendTask(this.#editor, { taskId: step.taskId, paragraphId: step.paragraphId, text: "", takesCaret: true }).ok;
    }
    const block = findBlock(this.#editor.doc, step.blockId);
    if (!block?.content) return false;
    const end = { blockId: step.blockId, offset: contentLength(block.content) };
    this.#typing = { left: step.text, blockId: step.blockId };
    return this.#editor.apply({ ops: [], actor: this.#editor.actor, selectionAfter: { kind: "text", anchor: end, head: end }, addToHistory: false }).ok;
  }

  #type(length: number): void {
    const { left, blockId } = this.#typing!;
    // The visitor may have deleted the block meanwhile; the caret then moved somewhere it shouldn't write.
    if (!findBlock(this.#editor.doc, blockId) || !this.#editor.command("insertText", { text: left.slice(0, length) }).ok) return this.#finish();
    const { selection } = this.#editor;
    this.#typing = { left: left.slice(length), blockId: selection.kind === "text" ? selection.head.blockId : blockId };
    if (this.#typing.left === "") this.#finish();
  }

  #finish(): void {
    this.#typing = null;
    this.#step++;
    this.#pause = PAUSE;
  }
}
