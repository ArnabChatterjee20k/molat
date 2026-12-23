// Who writes under each Yjs client id, from what verified peers publish in their presence. An agent keeps its id from run
// to run, so what it wrote while this editor was away has the model and run of its latest one.
import type { PresencePeer } from "@molat/backend";
import type { Actor } from "@molat/engine";

/** Ids are remembered after a peer leaves, since its last edits can arrive later. */
const maxRememberedIds = 1000;

export class ChangeAuthors {
  /** Null once two different actors named the same id: then neither is believed. */
  readonly #actors = new Map<number, Actor | null>();

  /** Takes in who is here now. A peer the backend didn't verify could name any actor, so it is left out. */
  note(peers: readonly PresencePeer[]): void {
    for (const { isVerified, actor, state } of peers) {
      const { clientId } = state;
      if (!isVerified || typeof clientId !== "number" || !Number.isSafeInteger(clientId) || clientId < 0) continue;
      const known = this.#actors.get(clientId);
      const isDisputed = known === null || (known !== undefined && (known.kind !== actor.kind || known.id !== actor.id));
      this.#actors.delete(clientId);
      this.#actors.set(clientId, isDisputed ? null : actor);
      if (this.#actors.size > maxRememberedIds) this.#actors.delete(this.#actors.keys().next().value!);
    }
  }

  actorOf(clientId: number): Actor | undefined {
    return this.#actors.get(clientId) ?? undefined;
  }
}
