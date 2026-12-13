// The conformance kit against the example: the adapter talking to the server over HTTP, as the editor would.
import { describeDocumentStore } from "@molat/backend-conformance";
import { afterAll, beforeAll } from "vitest";
import { createRestDocumentStore } from "../src/index.ts";
import { tokens } from "./accounts.ts";
import { startServerProcess, type ServerProcess } from "./rest-server.ts";

let server: ServerProcess;

beforeAll(async () => {
  server = await startServerProcess();
});
afterAll(() => server.close());

describeDocumentStore("REST example", {
  open: (role) =>
    createRestDocumentStore({
      baseUrl: server.baseUrl,
      token: async () => (role === "signed-out" ? "expired-token" : tokens[role]),
    }),
  roles: ["reader", "outsider", "signed-out"],
  restart: () => server.crash(),
});
