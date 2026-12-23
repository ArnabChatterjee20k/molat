// PresenceChannel over molat-server's awareness messages. The server stamps each state with the actor it checked.
import { BackendError, maxPresenceStateBytes, presenceTiming, type PresenceChannel, type PresencePeer, type PresenceState } from "@molat/backend";
import type { Actor } from "@molat/engine";
import { maxPresenceIdsPerConnection, type Connection } from "./connection.ts";
import { awarenessMessage, type AwarenessEntry } from "./wire.ts";

/** Time, injectable so tests can move it forward. `every` returns a function that stops the timer. */
export interface Clock {
  now(): number;
  every(ms: number, run: () => void): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  every(ms, run) {
    const timer = setInterval(run, ms);
    (timer as { unref?: () => void }).unref?.();
    return () => clearInterval(timer);
  },
};

const actorKinds = new Set(["user", "agent", "system"]);
const maxActorIdLength = 256;
/** How often stale peers are looked for. */
const staleCheckMs = 1000;

interface KnownPeer {
  readonly clock: number;
  readonly peer: PresencePeer;
}

export class MolatPresenceChannel implements PresenceChannel {
  /** This channel's awareness client id, from its connection; null when the connection has none left to give. */
  private readonly clientId: number | null;
  private clock: number;
  /** The state last published; undefined before the first publish. */
  private local: PresenceState | null | undefined;
  private readonly peers = new Map<number, KnownPeer>();
  private readonly listeners = new Set<(peers: readonly PresencePeer[]) => void>();
  private readonly stops: (() => void)[] = [];
  private isClosed = false;

  private readonly connection: Connection;
  private readonly time: Clock;

  constructor(connection: Connection, time: Clock) {
    this.connection = connection;
    this.time = time;
    connection.holders += 1;
    const taken = connection.takePresenceId();
    this.clientId = taken?.id ?? null;
    this.clock = taken?.clock ?? 0;
    this.stops.push(
      connection.onAwareness((entries) => this.receive(entries)),
      // The server forgets a connection's presence when it drops, so it is sent again on every connect, with a newer
      // clock: the server still remembers the old one and ignores a state that doesn't move past it.
      connection.onOpen(() => {
        if (!this.local) return;
        this.clock += 1;
        this.sendLocal();
      }),
      time.every(presenceTiming.republishMs, () => {
        if (this.local && connection.isOpen) {
          this.clock += 1;
          this.sendLocal();
        }
      }),
      time.every(staleCheckMs, () => this.dropStale()),
    );
  }

  async publish(state: PresenceState | null): Promise<void> {
    if (this.isClosed) throw new BackendError("offline", "the channel is closed");
    if (this.clientId === null) {
      throw new BackendError("invalid", `molat-server takes at most ${maxPresenceIdsPerConnection} presence channels open at once on one document`);
    }
    if (state !== null) {
      const bytes = new TextEncoder().encode(JSON.stringify(state)).byteLength;
      if (bytes > maxPresenceStateBytes) throw new BackendError("too-large", `presence state is ${bytes} bytes; at most ${maxPresenceStateBytes}`);
    }
    this.local = state;
    this.clock += 1;
    await this.connection.whenOpen();
    if (!this.isClosed) this.sendLocal();
  }

  subscribe(listener: (peers: readonly PresencePeer[]) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const stop of this.stops) stop();
    if (this.local && this.connection.isOpen) {
      this.local = null;
      this.clock += 1;
      this.sendLocal();
    }
    this.listeners.clear();
    if (this.clientId !== null) this.connection.returnPresenceId(this.clientId, this.clock);
    this.connection.release();
  }

  private sendLocal(): void {
    if (!this.connection.isOpen || this.clientId === null) return;
    const json = this.local ? JSON.stringify({ state: this.local }) : "null";
    this.connection.send(awarenessMessage(this.clientId, this.clock, json));
  }

  private receive(entries: readonly AwarenessEntry[]): void {
    let isChanged = false;
    for (const { clientId, clock, state } of entries) {
      if (clientId === this.clientId) continue;
      const known = this.peers.get(clientId);
      if (known && clock < known.clock) continue;
      if (state === null) {
        isChanged = this.peers.delete(clientId) || isChanged;
        continue;
      }
      const peer = peerFrom(clientId, state, this.time.now());
      if (!peer) {
        isChanged = this.peers.delete(clientId) || isChanged;
        continue;
      }
      this.peers.set(clientId, { clock, peer });
      isChanged = true;
    }
    if (isChanged) this.report();
  }

  private dropStale(): void {
    const cutoff = this.time.now() - presenceTiming.staleAfterMs;
    let isChanged = false;
    for (const [clientId, { peer }] of this.peers) {
      if (peer.updatedAt < cutoff) {
        this.peers.delete(clientId);
        isChanged = true;
      }
    }
    if (isChanged) this.report();
  }

  private report(): void {
    const peers = [...this.peers.values()].map(({ peer }) => peer);
    for (const listener of [...this.listeners]) listener(peers);
  }
}

/**
 * A peer from one awareness state. Its actor is the one molat-server stamped from its own check of the token, so it
 * is verified; a state without a valid stamp is ignored. The shared state is under `state`; anything else is not used.
 */
function peerFrom(clientId: number, state: unknown, now: number): PresencePeer | null {
  if (!isRecord(state)) return null;
  const actor = actorFrom(state.actor);
  if (!actor) return null;
  const shared = isRecord(state.state) ? (state.state as PresenceState) : {};
  return { peerId: String(clientId), actor, isVerified: true, state: shared, updatedAt: now };
}

function actorFrom(value: unknown): Actor | null {
  if (!isRecord(value)) return null;
  const { id, kind, model, runId } = value;
  if (typeof id !== "string" || id === "" || id.length > maxActorIdLength) return null;
  if (typeof kind !== "string" || !actorKinds.has(kind)) return null;
  return { id, kind: kind as Actor["kind"], ...(isShortString(model) ? { model } : {}), ...(isShortString(runId) ? { runId } : {}) };
}

const isShortString = (value: unknown): value is string => typeof value === "string" && value.length <= maxActorIdLength;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

