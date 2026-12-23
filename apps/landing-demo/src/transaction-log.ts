// The page's ledger: one line per transaction, with typing in one place folded into one line.
import { contentLength } from "@molat/engine";
import type { Actor, EditorChange, Operation } from "@molat/engine";

export interface LogLine {
  /** Who made the change, or "sync" for a note about the connection. */
  readonly author: string;
  readonly kind: Actor["kind"];
  readonly text: string;
  /** The number of the line's last transaction, counting from 1; null for a note. */
  readonly number: number | null;
}

/** Text typed or deleted in one place by one actor, over any number of transactions. */
interface TypingRun {
  readonly type: "insert_inline" | "remove_inline";
  readonly blockId: string;
  readonly offset: number;
  readonly length: number;
  readonly transactions: number;
}

const MAX_LINES = 100;
const MAX_OPS_SHOWN = 3;

function lengthOf(op: Extract<Operation, { type: TypingRun["type"] }>): number {
  return op.type === "insert_inline" ? contentLength(op.inlines) : op.length;
}

/** The run that `op` starts or carries on, or null when it isn't typing. */
function typingRun(op: Operation, before: TypingRun | null): TypingRun | null {
  if (op.type !== "insert_inline" && op.type !== "remove_inline") return null;
  const length = lengthOf(op);
  if (before?.type === op.type && before.blockId === op.blockId) {
    const transactions = before.transactions + 1;
    if (op.type === "insert_inline" && op.offset === before.offset + before.length) return { ...before, length: before.length + length, transactions };
    // Backspace moves left; Delete stays where it is.
    if (op.type === "remove_inline" && (op.offset + length === before.offset || op.offset === before.offset)) return { ...before, offset: op.offset, length: before.length + length, transactions };
  }
  return { type: op.type, blockId: op.blockId, offset: op.offset, length, transactions: 1 };
}

function describeRun(run: TypingRun): string {
  const text = `${run.type} ${run.blockId} @${run.offset} ${run.type === "insert_inline" ? "+" : "−"}${run.length}`;
  return run.transactions === 1 ? text : `${text} · ${run.transactions} transactions`;
}

function describeOp(op: Operation): string {
  switch (op.type) {
    case "insert_inline":
    case "remove_inline":
      return describeRun(typingRun(op, null)!);
    case "add_mark":
      return `add_mark ${op.mark.type} ${op.blockId} ${op.from}–${op.to}`;
    case "remove_mark":
      return `remove_mark ${op.markType} ${op.blockId} ${op.from}–${op.to}`;
    case "insert_block":
      return `insert_block ${op.block.id}`;
    case "set_block":
      return `set_block ${op.blockId}${typeof op.attrs?.checked === "boolean" ? ` checked: ${op.attrs.checked}` : ""}`;
    case "split_block":
      return `split_block ${op.blockId} @${op.offset} → ${op.newBlockId}`;
    case "merge_block":
      return `merge_block ${op.blockId} → ${op.intoBlockId}`;
    default:
      return `${op.type} ${op.blockId}`;
  }
}

export class TransactionLog {
  #lines: LogLine[] = [];
  #run: TypingRun | null = null;
  #count = 0;
  readonly #listeners: (() => void)[] = [];

  /** Oldest first. */
  get lines(): readonly LogLine[] {
    return this.#lines;
  }

  /** How many transactions there were, folded or not. */
  get count(): number {
    return this.#count;
  }

  onChange(listener: () => void): void {
    this.#listeners.push(listener);
  }

  add({ transaction, actor }: Pick<EditorChange, "transaction" | "actor">): void {
    const { ops } = transaction;
    if (ops.length === 0) return;
    this.#count++;
    const previous = this.#lines.at(-1);
    const before = previous?.author === actor.id ? this.#run : null;
    this.#run = ops.length === 1 ? typingRun(ops[0]!, before) : null;
    if (this.#run && this.#run.transactions > 1) this.#lines.pop();
    const shown = ops.slice(0, MAX_OPS_SHOWN).map(describeOp);
    if (ops.length > MAX_OPS_SHOWN) shown.push(`${ops.length - MAX_OPS_SHOWN} more`);
    this.#push({ author: actor.id, kind: actor.kind, text: this.#run ? describeRun(this.#run) : shown.join(" · "), number: this.#count });
  }

  /** A line about the connection, which is not a transaction. */
  note(text: string): void {
    this.#run = null;
    this.#push({ author: "sync", kind: "system", text, number: null });
  }

  #push(line: LogLine): void {
    this.#lines.push(line);
    if (this.#lines.length > MAX_LINES) this.#lines.shift();
    for (const listener of this.#listeners) listener();
  }
}
