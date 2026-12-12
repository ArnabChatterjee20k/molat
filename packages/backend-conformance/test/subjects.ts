// Subjects for the memory backend: the reference that passes every rule, and flawed copies that each break one.
import type { Actor } from "@molat/engine";
import { createManualClock } from "../src/clock.ts";
import { createFlawedMemoryBackend, type Access, type Flaw, type MemoryBackendOptions } from "../src/memory-backend.ts";
import type { DocumentStoreSubject, PresenceChannelSubject, Role, UpdateChannelSubject } from "../src/subject.ts";

export const maxUpdateBytes = 16 * 1024;

let actorCount = 0;

function actorFor(role: Role): Actor {
  return { kind: "user", id: `${role}-${++actorCount}` };
}

function accessFor(actor: Actor): Access {
  if (actor.id.startsWith("reader-")) return "read";
  if (actor.id.startsWith("stranger-")) return "none";
  return "edit";
}

export function memorySubjects(flaw?: Flaw, options: MemoryBackendOptions = {}) {
  const clock = createManualClock(Date.now());
  const memory = createFlawedMemoryBackend({ ...options, clock, accessFor, maxUpdateBytes }, flaw);
  const roles: readonly Role[] = ["reader", "stranger"];
  const updates: UpdateChannelSubject = {
    open: (documentId, role) => memory.backend({ actor: actorFor(role) }).updates!(documentId),
    roles,
    maxUpdateBytes,
    restart: () => memory.restart(),
    recreate: (documentId) => memory.recreate(documentId),
  };
  const presence: PresenceChannelSubject = {
    open: (documentId, actor) => memory.backend({ actor }).presence!(documentId),
    isIdentityVerified: true,
    drop: (channel) => memory.drop(channel),
    advanceTime: async (ms) => clock.advance(ms),
  };
  const documents: DocumentStoreSubject = {
    open: (role) => memory.backend({ actor: actorFor(role) }).documents!,
    roles,
    restart: () => memory.restart(),
  };
  return { updates, presence, documents };
}
