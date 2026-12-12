// How the kit opens molat-server channels as an editor, a reader and a stranger.
import type { Role, UpdateChannelSubject } from "@molat/backend-conformance";
import type { Actor } from "@molat/engine";
import { createMolatBackend } from "../src/index.ts";
import type { TestServer } from "./molat-server.ts";

/** Rules molat-server can't pass yet, and why. */
export const molatKnownGaps = {
  "survives-restart":
    "#106: molat-server acknowledges an update once it is in memory and writes it to Postgres up to MOLAT_FLUSH_INTERVAL_MS later, so a crash in between loses it",
  unauthorized:
    "#139: molat-server refuses a bad token with HTTP 401 on the upgrade, which a browser WebSocket can't read, so the adapter sees only a dropped connection",
};

let actorCount = 0;

export function roleSubjects(server: () => TestServer, options: { maxMessageBytes: number }): Pick<UpdateChannelSubject, "open" | "roles"> {
  return {
    roles: ["reader", "stranger"],
    open(documentId: string, role: Role) {
      const actor: Actor = { kind: "user", id: `${role}-${++actorCount}` };
      const token = async () => (role === "stranger" ? server().foreignToken(actor) : server().token(actor, role === "reader" ? "read" : "edit"));
      return createMolatBackend({ url: server().url, identity: { actor, token }, maxMessageBytes: options.maxMessageBytes, timeoutMs: 1000 }).updates!(documentId);
    },
  };
}
