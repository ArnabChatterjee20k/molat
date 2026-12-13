// How the kit opens molat-server channels in each role.
import type { KnownGap, PresenceChannelSubject, Role, UpdateChannelSubject } from "@molat/backend-conformance";
import type { Actor } from "@molat/engine";
import { createMolatBackend, type Clock } from "../src/index.ts";
import { decodeCursor, encodeCursor } from "../src/cursor.ts";
import type { TestServer } from "./molat-server.ts";

const refusedUpgrade =
  "#139: molat-server refuses the WebSocket upgrade with HTTP 401, which a WebSocket client can't read, so the adapter sees only a dropped connection (offline)";

/** Rules molat-server can't pass yet, why, and how each one fails today. */
export const molatKnownGaps: Readonly<Record<string, KnownGap>> = {
  "survives-restart": {
    reason:
      "#106: molat-server acknowledges an update once it is in memory and writes it to Postgres up to MOLAT_FLUSH_INTERVAL_MS later, so a crash in between loses it",
    failsWith: "after a crash and restart, acknowledged updates are missing",
  },
  "no-access": { reason: refusedUpgrade, failsWith: 'but rejected with "offline"' },
  "signed-out": { reason: refusedUpgrade, failsWith: 'but rejected with "offline"' },
};

/** Relays go through a real socket, so the "must not happen" checks watch a little longer than in memory. */
const settleMs = 300;

let actorCount = 0;

export function updateSubject(server: () => TestServer, options: { maxMessageBytes: number }): UpdateChannelSubject {
  return {
    roles: ["reader", "outsider", "signed-out"],
    settleMs,
    open(documentId: string, role: Role) {
      const actor: Actor = { kind: "user", id: `${role}-${++actorCount}` };
      const token = async () => {
        if (role === "signed-out") return server().foreignToken(actor);
        // Signed in, but the token grants another document only.
        if (role === "outsider") return server().token(actor, "edit", `${documentId}-other`);
        return server().token(actor, role === "reader" ? "read" : "edit");
      };
      return createMolatBackend({ url: server().url, identity: { actor, token }, maxMessageBytes: options.maxMessageBytes, timeoutMs: 1000 }).updates!(documentId);
    },
    // A cursor is a state vector; one with a client clock past the server's is beyond its position.
    cursorBeyond(cursor) {
      const [, documentId] = cursor.split(".");
      const stateVector = decodeCursor(cursor, documentId!);
      if (!stateVector) throw new Error(`not a molat cursor: ${cursor}`);
      const [client, clock] = [...stateVector][0] ?? [1, 0];
      return encodeCursor(documentId!, new Map([...stateVector, [client, clock + 1000]]));
    },
  };
}

export function presenceSubject(server: () => TestServer, clock: Clock & { advance(ms: number): void }): PresenceChannelSubject {
  return {
    roles: ["reader"],
    settleMs,
    isIdentityVerified: true,
    open: (documentId, actor, role) =>
      createMolatBackend({
        url: server().url,
        identity: { actor, token: async () => server().token(actor, role === "reader" ? "read" : "edit") },
        clock,
        timeoutMs: 1000,
      }).presence!(documentId),
    advanceTime: async (ms) => clock.advance(ms),
  };
}
