// Ben, when the visitor asks him to write: he types a line at the end of the plan, in his own copy.
import { contentLength, findBlock } from "@molat/engine";
import type { Editor, Selection } from "@molat/engine";

const lines = [" I can, on the way over.", " Half past six at mine if anyone needs a lift.", " And no nuts in it, I asked."];

export class TypingBen {
  readonly #editor: Editor;
  #next = 0;
  #left = "";

  constructor(editor: Editor) {
    this.#editor = editor;
  }

  get isTyping(): boolean {
    return this.#left !== "";
  }

  /** Whether he has something left to say. */
  get hasMore(): boolean {
    return this.#next < lines.length;
  }

  start(): void {
    if (!this.isTyping && this.hasMore) this.#left = lines[this.#next++]!;
  }

  /** Types the next characters at the end of the last text, and returns where his caret is then; null when he is done. */
  type(count: number): Selection | null {
    if (!this.isTyping) return null;
    const blockId = findBlock(this.#editor.doc, "cake") ? "cake" : this.#editor.doc.blocks.findLast((block) => block.content)?.id;
    const offset = blockId === undefined ? 0 : contentLength(findBlock(this.#editor.doc, blockId)?.content ?? []);
    const text = this.#left.slice(0, count);
    this.#left = this.#left.slice(count);
    if (blockId === undefined || !this.#editor.apply({ ops: [{ type: "insert_inline", blockId, offset, inlines: [{ text }] }], actor: this.#editor.actor }).ok) {
      this.#left = "";
      return null;
    }
    const caret = { blockId, offset: offset + text.length };
    return this.isTyping ? { kind: "text", anchor: caret, head: caret } : null;
  }
}
