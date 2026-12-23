// Subjects for the memory backend: the reference that passes every rule, and flawed copies that each break one.
import { createMemoryBackend, type Access, type MemoryBackendOptions } from "@molat/backend/memory";
import type { Actor } from "@molat/engine";
import { createManualClock } from "../src/manual-clock.ts";
import type { AssetStoreSubject, CommentStoreSubject, DocumentStoreSubject, PresenceChannelSubject, Role, SuggestionDetailsStoreSubject, UpdateChannelSubject } from "../src/subject.ts";
import { createFlawedMemoryBackend, type Flaw } from "./flawed-memory-backend.ts";

export const maxUpdateBytes = 16 * 1024;

let actorCount = 0;

function actorFor(role: Role): Actor {
  return { kind: "user", id: `${role}-${++actorCount}` };
}

function accessFor(actor: Actor): Access {
  if (actor.id.startsWith("reader-")) return "read";
  if (actor.id.startsWith("outsider-")) return "none";
  if (actor.id.startsWith("signed-out-")) return "signed-out";
  return "edit";
}

export function memorySubjects(flaw?: Flaw, options: MemoryBackendOptions = {}) {
  const clock = createManualClock(Date.now());
  const settings = { ...options, clock, accessFor, maxUpdateBytes };
  const memory = flaw ? createFlawedMemoryBackend(settings, flaw) : createMemoryBackend(settings);
  const roles: readonly Role[] = ["reader", "outsider", "signed-out"];
  const updates: UpdateChannelSubject = {
    open: (documentId, role) => memory.backend({ actor: actorFor(role) }).updates!(documentId),
    roles,
    maxUpdateBytes,
    // The reference cursor is `<incarnation>:<seq>`, so a test can build one beyond the current position.
    cursorBeyond: (cursor) => cursor.replace(/:(\d+)$/, (_, seq: string) => `:${Number(seq) + 1000}`),
    restart: () => memory.restart(),
    backup: (documentId) => memory.backup(documentId),
  };
  const presence: PresenceChannelSubject = {
    open: (documentId, actor) => memory.backend({ actor }).presence!(documentId),
    roles: ["reader"],
    isIdentityVerified: true,
    displayNameOf: (actor) => actor.id,
    drop: (channel) => memory.drop(channel),
    advanceTime: async (ms) => clock.advance(ms),
  };
  const documents: DocumentStoreSubject = {
    open: (role) => memory.backend({ actor: actorFor(role) }).documents!,
    roles,
    restart: () => memory.restart(),
  };
  const comments: CommentStoreSubject = {
    open: (role) => memory.backend({ actor: actorFor(role) }).comments!,
    roles,
  };
  const suggestions: SuggestionDetailsStoreSubject = {
    open: (role) => memory.backend({ actor: actorFor(role) }).suggestionDetails!,
    roles,
  };
  const assets: AssetStoreSubject = {
    open: (role) => memory.assets({ actor: actorFor(role) }),
    roles,
    read: async (url) => memory.readAsset(url),
  };
  return { updates, presence, documents, comments, suggestions, assets };
}
