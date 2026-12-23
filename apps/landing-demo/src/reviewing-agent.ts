// The agent on the first screen. What it says is scripted, but it edits its own copy through its own
// editor in suggestion mode, as any agent would, so everything it changes waits for the visitor.
import { contentLength, findBlock, findSuggestions, textBlocks } from "@molat/engine";
import type { BlockId, Editor } from "@molat/engine";
import { openingSuggestion } from "./opening-document.ts";
import { findWordingFixes } from "./wording-rules.ts";

const addedSentence = { blockId: "how", text: " Undo takes back your own edits, never anyone else’s.", reason: "Worth saying: everyone’s undo is their own." };

/** Ticks the agent waits before it starts typing. */
const FIRST_PAUSE = 24;

export type AgentStatus = "reading" | "typing" | "done";

export class ReviewingAgent {
  readonly #editor: Editor;
  readonly #reasons = new Map<string, string>([[openingSuggestion, "I’m in this document too."]]);
  #pause = FIRST_PAUSE;
  /** What is being typed: the text left, and the block it goes in. Null before and after. */
  #typing: { readonly left: string; readonly blockId: BlockId } | null = null;
  #hasTyped = false;

  constructor(editor: Editor) {
    this.#editor = editor;
    editor.command("setSuggesting", { on: true });
  }

  get status(): AgentStatus {
    if (this.#typing) return "typing";
    return this.#hasTyped ? "done" : "reading";
  }

  /** Why the agent suggested this, or undefined for a suggestion that isn't its own. */
  reasonFor(suggestion: string): string | undefined {
    return this.#reasons.get(suggestion);
  }

  /** Does the agent's next bit of work: waits, or types one character. */
  tick(): void {
    if (this.#hasTyped) return;
    if (this.#pause-- > 0) return;
    if (!this.#typing && !this.#start()) return this.#finish();
    this.#type(1);
  }

  /** Does everything that is left at once, for a visitor who prefers reduced motion. */
  finishNow(): void {
    if (this.#hasTyped) return;
    if (this.#typing || this.#start()) this.#type(this.#typing!.left.length);
    else this.#finish();
  }

  /** Suggests what the wording rules find in the document. Returns how many. */
  check(): number {
    this.finishNow();
    const fixes = findWordingFixes(textBlocks(this.#editor.doc));
    for (const { blockId, from, to, text, reason } of fixes) {
      this.#noteReason(reason, () => {
        const selection = { kind: "text" as const, anchor: { blockId, offset: from }, head: { blockId, offset: to } };
        this.#editor.apply({ ops: [], actor: this.#editor.actor, selectionAfter: selection, addToHistory: false });
        this.#editor.command("insertText", { text });
      });
    }
    return fixes.length;
  }

  /** Puts the agent's caret where the sentence goes. False when that place is gone. */
  #start(): boolean {
    const block = findBlock(this.#editor.doc, addedSentence.blockId);
    if (!block?.content) return false;
    const end = { blockId: block.id, offset: contentLength(block.content) };
    this.#typing = { left: addedSentence.text, blockId: block.id };
    return this.#editor.apply({ ops: [], actor: this.#editor.actor, selectionAfter: { kind: "text", anchor: end, head: end }, addToHistory: false }).ok;
  }

  #type(length: number): void {
    const { left, blockId } = this.#typing!;
    const { selection } = this.#editor;
    // The visitor may have deleted the block meanwhile; the caret then moved somewhere it shouldn't write.
    if (selection.kind !== "text" || !findBlock(this.#editor.doc, blockId)) return this.#finish();
    let isTyped = false;
    this.#noteReason(addedSentence.reason, () => void (isTyped = this.#editor.command("insertText", { text: left.slice(0, length) }).ok));
    this.#typing = { left: left.slice(length), blockId: selection.head.blockId };
    if (!isTyped || this.#typing.left === "") this.#finish();
  }

  #finish(): void {
    this.#typing = null;
    this.#hasTyped = true;
  }

  /** Remembers why, for the suggestions that `edit` makes. */
  #noteReason(reason: string, edit: () => void): void {
    edit();
    for (const { id } of findSuggestions(this.#editor.doc)) if (!this.#reasons.has(id)) this.#reasons.set(id, reason);
  }
}
