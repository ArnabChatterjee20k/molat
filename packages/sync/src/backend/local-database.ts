import type { Actor } from "@molat/engine";

/** One local database per user, so nobody sends or sees edits another user of this browser left behind. */
export function localDatabaseName(actor: Actor): string {
  return `molat-${actor.kind}-${actor.id}`;
}
