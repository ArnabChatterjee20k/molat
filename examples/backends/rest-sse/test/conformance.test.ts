// The REST + SSE example passes the UpdateChannel and PresenceChannel rules of the conformance kit.
import { createManualClock, describePresenceChannel, describeUpdateChannel, type Role } from "@molat/backend-conformance";
import type { Actor } from "@molat/engine";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import { startSseServer, type SseServer, type User } from "../src/server.ts";
import { createSsePresenceChannel, createSseUpdateChannel, SsePresenceChannel } from "../src/sse-backend.ts";

const maxUpdateBytes = 64 * 1024;
const directory = mkdtempSync(join(tmpdir(), "molat-sse-example-"));
const clock = createManualClock(Date.now());
const users = new Map<string, User>();
const roles = new WeakMap<User, Role>();
let actorCount = 0;

/** A token for a new user in `role`. Each test client is its own user, as the kit expects. */
function tokenFor(role: Exclude<Role, "signed-out">, actor: Actor = { kind: "user", id: `${role}-${++actorCount}` }): string {
  const token = `${role}:${actor.id}`;
  const user: User = { actor: { kind: actor.kind, id: actor.id }, name: nameOf(actor) };
  users.set(token, user);
  roles.set(user, role);
  return token;
}

const nameOf = (actor: Actor) => `Name of ${actor.id}`;
let server: SseServer;
let port = 0;

async function start(): Promise<void> {
  server = await startSseServer({
    databasePath: join(directory, "molat.sqlite"),
    users,
    access: (user) => ({ editor: "edit", reader: "read", outsider: "none", "signed-out": "none" } as const)[roles.get(user) ?? "outsider"],
    maxUpdateBytes,
    clock,
    port,
  });
  port = Number(new URL(server.url).port);
}

beforeAll(start);

afterAll(async () => {
  await server.crash();
  rmSync(directory, { recursive: true, force: true });
});

const optionsFor = (token: string) => ({ baseUrl: server.url, identity: { token: async () => token } });

describeUpdateChannel(
  "REST + SSE example",
  {
    open: (documentId, role) => createSseUpdateChannel(documentId, optionsFor(role === "signed-out" ? "expired-token" : tokenFor(role))),
    roles: ["reader", "outsider", "signed-out"],
    maxUpdateBytes,
    settleMs: 300,
    cursorBeyond: (cursor) => cursor.replace(/:(\d+)$/, (_, seq: string) => `:${Number(seq) + 1000}`),
    backup: async (documentId) => {
      const backup = server.backup(documentId);
      return { restore: async () => backup.restore() };
    },
    restart: async () => {
      await server.crash();
      await start();
    },
  },
  { timeoutMs: 5000 },
);

describePresenceChannel("REST + SSE example", {
  open: (documentId, actor, role = "editor") => createSsePresenceChannel(documentId, { ...optionsFor(tokenFor(role, actor)), clock }),
  roles: ["reader"],
  isIdentityVerified: true,
  displayNameOf: nameOf,
  settleMs: 300,
  drop: (channel) => (channel as SsePresenceChannel).disappear(),
  advanceTime: async (ms) => clock.advance(ms),
});
