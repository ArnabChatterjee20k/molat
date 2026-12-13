import { blockOf } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import type { Block, BlockId } from "./model.ts";
import type { MolatError, Operation } from "./operation.ts";
import { fail } from "./result.ts";
import { addEdit } from "./state.ts";
import type { Draft } from "./state.ts";

// A command builds a draft. A step that fails aborts the whole command; the state stays as it was.
export class Abort {
  readonly error: MolatError;

  constructor(error: MolatError) {
    this.error = error;
  }
}

export function abort(code: string, message: string, fix?: string, details?: Record<string, unknown>): never {
  throw new Abort(fail(code, message, fix, details).error);
}

export function notApplicable(message: string, fix?: string): never {
  return abort("command_not_applicable", message, fix);
}

export function badArgs(command: string, message: string, fix: string): never {
  return abort("invalid_arguments", `${command}: ${message}`, fix);
}

/** Applies an edit; in suggestion mode it becomes a suggestion (or is refused). */
export function step(d: Draft, op: Operation): void {
  const result = addEdit(d, op);
  if (!result.ok) throw new Abort(result.error);
}

export const view = (d: Draft): DocView => d.run.view;

export function block(d: Draft, id: BlockId): Block {
  const found = blockOf(view(d), id);
  if (!found) return abort("block_not_found", `No block with id "${id}".`);
  return found;
}
