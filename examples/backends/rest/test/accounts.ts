// The test accounts: one bearer token per role the conformance kit asks for.
import type { Access } from "../src/server.ts";

export const tokens = { editor: "editor-token", reader: "reader-token", outsider: "outsider-token" } as const;

const users = new Map<string, string>([
  [tokens.editor, "ada"],
  [tokens.reader, "grace"],
  [tokens.outsider, "mallory"],
]);

export function userFor(token: string): string | undefined {
  return users.get(token);
}

export function accessFor(userId: string): Access {
  return userId === "ada" ? "edit" : userId === "grace" ? "read" : "none";
}
