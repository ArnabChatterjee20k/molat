// Test accounts. A user's id says its role, so the kit's actors ("user-1", "reader-2") get the access they expect.
import type { Access, User } from "../src/server.ts";

export function tokenFor(userId: string): string {
  return `token:${userId}`;
}

export function displayNameOf(userId: string): string {
  return `Name of ${userId}`;
}

export function userFor(token: string): User | undefined {
  const id = /^token:([A-Za-z0-9_-]{1,64})$/.exec(token)?.[1];
  return id === undefined ? undefined : { id, name: displayNameOf(id) };
}

export function accessFor(user: User): Access {
  if (user.id.startsWith("outsider-")) return "none";
  return user.id.startsWith("reader-") ? "read" : "edit";
}
