// The conformance kit against the adapters, through the real `appwrite` web SDK, with Appwrite mocked at the HTTP and
// WebSocket level. A hosted backend can't be crashed, restored or have its clock moved from a test, so those hooks are
// left out and the kit skips the rules that need them (see the README for how to check those by hand).
import { describeDocumentStore, describePresenceChannel, describeUpdateChannel } from "@molat/backend-conformance";
import { afterAll, beforeAll } from "vitest";
import { createAppwriteDocumentStore, createAppwritePresenceChannel, createAppwriteUpdateChannel } from "../src/index.ts";
import type { MockAppwrite } from "./mock-appwrite.ts";
import { maxUpdateBytes, projectFor, startProject } from "./project.ts";

// What Realtime misses while its socket opens arrives with the next poll, so the usual 3 s would be most of these tests' time.
const pollMs = 200;

let appwrite: MockAppwrite;
beforeAll(async () => {
  appwrite = await startProject();
});
afterAll(() => appwrite.close());

describeDocumentStore("Appwrite example", {
  open: (role) => createAppwriteDocumentStore(projectFor(appwrite, role)),
  roles: ["reader", "outsider", "signed-out"],
  settleMs: 300,
});

describeUpdateChannel(
  "Appwrite example",
  {
    open: (documentId, role) => createAppwriteUpdateChannel({ ...projectFor(appwrite, role), maxUpdateBytes, pollMs }, documentId),
    roles: ["reader", "outsider", "signed-out"],
    maxUpdateBytes,
    // Cursors are `<incarnation>:<seq>`, so a test can build one past the current position.
    cursorBeyond: (cursor) => {
      const [incarnation, seq] = cursor.split(":");
      return `${incarnation}:${Number(seq) + 1000}`;
    },
    settleMs: 300,
  },
  { timeoutMs: 5000 },
);

describePresenceChannel(
  "Appwrite example",
  {
    open: (documentId, actor, role) => createAppwritePresenceChannel(projectFor(appwrite, role ?? "editor", actor.id), documentId, { pollMs }),
    roles: ["reader"],
    isIdentityVerified: true,
    settleMs: 300,
  },
  { timeoutMs: 5000 },
);
