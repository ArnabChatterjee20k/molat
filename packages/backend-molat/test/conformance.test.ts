// The conformance kit against a real molat-server, in process, with its store in memory.
import { createManualClock, describeAssetStore, describePresenceChannel, describeUpdateChannel } from "@molat/backend-conformance";
import { afterAll, beforeAll } from "vitest";
import { syncUpdateFraming } from "../src/index.ts";
import { startServer, type TestServer } from "./molat-server.ts";
import { assetSubject, molatKnownGaps, presenceSubject, updateSubject } from "./subjects.ts";

const maxMessageBytes = 64 * 1024;
let server: TestServer;

beforeAll(async () => {
  server = await startServer({ maxMessageBytes });
});
afterAll(() => server.close());

describeUpdateChannel(
  "molat-server",
  { ...updateSubject(() => server, { maxMessageBytes }), maxUpdateBytes: maxMessageBytes - syncUpdateFraming, restart: () => server.crash() },
  { knownGaps: molatKnownGaps },
);

describePresenceChannel("molat-server", presenceSubject(() => server, createManualClock(Date.now())));

describeAssetStore("molat-server", assetSubject(() => server));
