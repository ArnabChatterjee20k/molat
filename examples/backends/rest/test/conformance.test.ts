// The REST example passes the DocumentStore rules of the conformance kit.
import { describeDocumentStore, type Role } from "@molat/backend-conformance";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import { createRestDocumentStore } from "../src/rest-document-store.ts";
import { startRestServer, type RestServer, type User } from "../src/server.ts";

const tokens: Record<Exclude<Role, "signed-out">, string> = { editor: "editor-token", reader: "reader-token", outsider: "outsider-token" };
const users = new Map<string, User>(Object.entries(tokens).map(([role, token]) => [token, { id: role }]));
const directory = mkdtempSync(join(tmpdir(), "molat-rest-example-"));
const start = () => startRestServer({ directory, users, access: (user) => (user.id === "editor" ? "edit" : user.id === "reader" ? "read" : "none") });
let server: RestServer;

beforeAll(async () => {
  server = await start();
});

afterAll(async () => {
  await server.crash();
  rmSync(directory, { recursive: true, force: true });
});

describeDocumentStore("REST example", {
  open: (role) =>
    createRestDocumentStore({
      baseUrl: server.url,
      identity: { token: async () => (role === "signed-out" ? "expired-token" : tokens[role]) },
    }),
  roles: ["reader", "outsider", "signed-out"],
  restart: async () => {
    await server.crash();
    server = await start();
  },
});
