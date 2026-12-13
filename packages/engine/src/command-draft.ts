import type { AppliedOperation } from "./apply-operation.ts";
import { blockOf } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import type { Block, BlockId } from "./model.ts";
import type { MolatError, Operation } from "./operation.ts";
import { fail } from "./result.ts";
import { addOperation } from "./state.ts";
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

export function step(d: Draft, op: Operation): AppliedOperation {
  const result = addOperation(d, op);
  if (!result.ok) throw new Abort(result.error);
  return result.value;
}

export const view = (d: Draft): DocView => d.run.view;

export function block(d: Draft, id: BlockId): Block {
  const found = blockOf(view(d), id);
  if (!found) return abort("block_not_found", `No block with id "${id}".`);
  return found;
}
