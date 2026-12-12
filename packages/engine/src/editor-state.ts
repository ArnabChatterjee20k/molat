import type { Actor, Attrs, BlockId, Doc, Mark, Selection } from "./model.ts";
import type { Result, Transaction } from "./operation.ts";

/**
 * What UI elements (toolbar, menus, drag handle) need from an editor, and nothing more.
 * `@molat/elements` depends only on this, so it can be built and tested with a fake.
 */
export interface EditorController {
  readonly doc: Doc;
  readonly selection: Selection;
  /** Increases by one with every applied transaction. */
  readonly version: number;

  /** Runs a named command, e.g. "toggleMark" with `{ type: "bold" }`. */
  run(command: string, args?: Readonly<Record<string, unknown>>): Result;
  /** Whether the command would succeed now; used to enable or disable buttons. */
  can(command: string, args?: Readonly<Record<string, unknown>>): boolean;
  /** Whether a mark is on the whole selection, or a block type/attrs is the current block. */
  isActive(name: string, attrs?: Attrs): boolean;
  /** Marks that typed text would get right now. */
  activeMarks(): readonly Mark[];

  /** Applies a transaction. On success, returns it with every op's "filled in by apply" fields set. */
  apply(transaction: Transaction): Result<Transaction>;
  /** Called after every applied transaction. Returns an unsubscribe function. */
  subscribe(listener: (change: EditorChange) => void): () => void;

  /** Screen rectangle of the selection or of a block, for positioning popovers. Null when not visible. */
  rectOf(target: Selection | BlockId): Rect | null;
  focus(): void;
}

/** A rectangle in viewport pixels. Kept DOM-free so the engine compiles without the DOM lib. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface EditorChange {
  /** The applied transaction, with every op's "filled in by apply" fields set (safe to invert). */
  readonly transaction: Transaction;
  readonly docChanged: boolean;
  readonly selectionChanged: boolean;
  readonly actor: Actor;
}
