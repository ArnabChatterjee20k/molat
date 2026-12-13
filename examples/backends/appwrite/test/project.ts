// The Appwrite project the tests run against: the mock, set up the way the README tells you to set up a real one.
import type { Role } from "@molat/backend-conformance";
import { Client } from "appwrite";
import type { AppwriteProject } from "../src/index.ts";
import { startMockAppwrite, type MockAppwrite } from "./mock-appwrite.ts";

// The SDK's realtime heartbeat reads `window`; tests run in Node.
(globalThis as { window?: unknown }).window ??= globalThis;

export const maxUpdateBytes = 64 * 1024;
const member = "label:molat-member";
const editor = "label:molat-editor";

export function startProject(now?: () => number): Promise<MockAppwrite> {
  return startMockAppwrite({
    databaseId: "molat",
    tables: {
      documents: { read: [member], create: [editor], unique: [["documentId", "version"]], sizes: { documentId: 64, doc: 1024 * 1024 } },
      // 4/3 of the update limit, for base64.
      updates: { read: [member], create: [editor], unique: [["documentId", "seq"]], sizes: { documentId: 64, bytes: Math.ceil((maxUpdateBytes * 4) / 3) } },
      incarnations: { read: [member], create: [editor], unique: [["documentId"]], sizes: { documentId: 64, incarnation: 36 } },
    },
    bucket: { id: "assets", maxFileBytes: 1024 * 1024 },
    ...(now ? { now } : {}),
  });
}

let userCount = 0;

/** A client signed in as a new user of `role`, as the kit asks for, or with an id of the test's choosing. */
export function projectFor(appwrite: MockAppwrite, role: Role, userId = `${role}-${++userCount}`): AppwriteProject {
  const client = new Client().setEndpoint(appwrite.endpoint).setProject(appwrite.project);
  const labels = role === "editor" ? ["molat-member", "molat-editor"] : role === "reader" ? ["molat-member"] : [];
  client.setSession(role === "signed-out" ? "expired-session" : appwrite.signIn({ id: userId, name: `Name of ${userId}`, labels }));
  return { client, timeoutMs: 5000 };
}
