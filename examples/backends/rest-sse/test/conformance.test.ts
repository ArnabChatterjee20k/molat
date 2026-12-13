// The conformance kit against the example: the adapters talking to the server over HTTP and SSE, as the editor would.
// Updates run against a server in its own process, so `restart` is a real crash (SIGKILL). Presence runs against one
// in this process, sharing a manual clock with the channels, so the kit can move presence timing forward.
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PresenceChannel } from "@molat/backend";
import { createManualClock, describePresenceChannel, describeUpdateChannel } from "@molat/backend-conformance";
import { afterAll, beforeAll } from "vitest";
import { createSsePresenceChannel, createSseUpdateChannel } from "../src/index.ts";
import { backupDocument, createSyncServer } from "../src/server-index.ts";
import { accessFor, displayNameOf, tokenFor, userFor } from "./accounts.ts";
import { startServerProcess, type ServerProcess } from "./server-process.ts";

const maxUpdateBytes = 64 * 1024;
let updateServer: ServerProcess;
let clientCount = 0;

const clock = createManualClock(Date.now());
const directory = mkdtempSync(join(tmpdir(), "molat-rest-sse-presence-"));
const presenceServer = createSyncServer({ databasePath: join(directory, "documents.sqlite"), userFor, accessFor, clock });
let presenceUrl = "";

beforeAll(async () => {
  updateServer = await startServerProcess(maxUpdateBytes);
  await new Promise<void>((resolve) => presenceServer.listen(0, "127.0.0.1", resolve));
  presenceUrl = `http://127.0.0.1:${(presenceServer.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await updateServer.close();
  presenceServer.closeAllConnections();
  await new Promise((resolve) => presenceServer.close(resolve));
  rmSync(directory, { recursive: true, force: true });
});

describeUpdateChannel(
  "REST+SSE example",
  {
    open: (documentId, role) => {
      const userId = `${role}-${++clientCount}`;
      return createSseUpdateChannel({ baseUrl: updateServer.baseUrl, token: async () => (role === "signed-out" ? "expired-token" : tokenFor(userId)) }, documentId);
    },
    roles: ["reader", "outsider", "signed-out"],
    maxUpdateBytes,
    restart: () => updateServer.crash(),
    backup: async (documentId) => {
      const backup = backupDocument(updateServer.databasePath, documentId);
      return { restore: async () => backup.restore() };
    },
    // Cursors are `<incarnation>:<seq>`, so a test can build one past the server's position.
    cursorBeyond: (cursor) => {
      const [incarnation, seq] = cursor.split(":");
      return `${incarnation}:${Number(seq) + 1000}`;
    },
  },
  { timeoutMs: 5000 },
);

/** A fetch that stops working for good when killed, as if the client's machine went away. */
function killableFetch(): { fetch: typeof fetch; kill(): void } {
  const killed = new AbortController();
  return {
    fetch: (input, init) => {
      if (killed.signal.aborted) return Promise.reject(new TypeError("the client is gone"));
      return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, killed.signal]) : killed.signal });
    },
    kill: () => killed.abort(),
  };
}

const kills = new Map<PresenceChannel, () => void>();

describePresenceChannel("REST+SSE example", {
  open: (documentId, actor) => {
    const client = killableFetch();
    const channel = createSsePresenceChannel({ baseUrl: presenceUrl, token: async () => tokenFor(actor.id), fetch: client.fetch }, documentId, { timer: clock });
    kills.set(channel, client.kill);
    return channel;
  },
  roles: ["reader"],
  isIdentityVerified: true,
  displayNameOf: (actor) => displayNameOf(actor.id),
  drop: (channel) => kills.get(channel)!(),
  // Moves the shared clock, then lets the requests it set off (republishing) reach the server.
  advanceTime: async (ms) => {
    clock.advance(ms);
    await new Promise((resolve) => setTimeout(resolve, 2));
  },
});
