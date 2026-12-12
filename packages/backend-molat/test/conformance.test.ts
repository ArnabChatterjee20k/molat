// The conformance kit against a real molat-server, in process, with its store in memory.
import { createManualClock, describePresenceChannel, describeUpdateChannel } from "@molat/backend-conformance";
import type { Actor } from "@molat/engine";
import { afterAll, beforeAll } from "vitest";
import { createMolatBackend, syncUpdateFraming } from "../src/index.ts";
import { molatKnownGaps, roleSubjects } from "./subjects.ts";
import { startServer, type TestServer } from "./molat-server.ts";

const maxMessageBytes = 64 * 1024;
let server: TestServer;

beforeAll(async () => {
  server = await startServer({ maxMessageBytes });
});
afterAll(() => server.close());

const clock = createManualClock(Date.now());

describeUpdateChannel(
  "molat-server",
  {
    ...roleSubjects(() => server, { maxMessageBytes }),
    maxUpdateBytes: maxMessageBytes - syncUpdateFraming,
    restart: () => server.crash(),
  },
  { knownGaps: molatKnownGaps },
);

describePresenceChannel("molat-server", {
  open: (documentId: string, actor: Actor) =>
    createMolatBackend({ url: server.url, identity: { actor, token: async () => server.token(actor, "read") }, clock, timeoutMs: 1000 }).presence!(documentId),
  isIdentityVerified: true,
  advanceTime: async (ms) => clock.advance(ms),
});
