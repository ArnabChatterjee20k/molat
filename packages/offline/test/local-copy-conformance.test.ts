import "fake-indexeddb/auto";
import { createMemoryBackend, describeUpdateChannel, type Role, type UpdateChannelSubject } from "@molat/backend-conformance";
import { withLocalCopy } from "../src/local-copy.ts";

const maxUpdateBytes = 16 * 1024;
let actorCount = 0;
let databaseCount = 0;

const memory = createMemoryBackend({
  maxUpdateBytes,
  accessFor: (actor) => {
    if (actor.id.startsWith("reader-")) return "read";
    if (actor.id.startsWith("outsider-")) return "none";
    if (actor.id.startsWith("signed-out-")) return "signed-out";
    return "edit";
  },
});

// Every client gets its own local copy, as a separate browser profile would.
const subject: UpdateChannelSubject = {
  open: (documentId, role: Role) =>
    withLocalCopy(memory.backend({ actor: { kind: "user", id: `${role}-${++actorCount}` } }).updates!(documentId), {
      documentId,
      indexedDB,
      databaseName: `agent-conformance-copy-${++databaseCount}`,
      BroadcastChannel: null,
    }),
  roles: ["reader", "outsider", "signed-out"],
  maxUpdateBytes,
  cursorBeyond: (cursor) => cursor.replace(/:(\d+)$/, (_, seq: string) => `:${Number(seq) + 1000}`),
  restart: () => memory.restart(),
  backup: (documentId) => memory.backup(documentId),
};

describeUpdateChannel("withLocalCopy over the memory backend", subject);
