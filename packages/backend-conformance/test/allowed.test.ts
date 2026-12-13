// The rules pass backends that keep the contract in ways the reference backend doesn't.
import { isBackendError, type DocumentStore, type UpdateChannel } from "@molat/backend";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { ruleContext } from "../src/describe.ts";
import { documentStoreRules } from "../src/document-store-rules.ts";
import type { DocumentStoreSubject, UpdateChannelSubject } from "../src/subject.ts";
import { updateChannelRules } from "../src/update-channel-rules.ts";
import { memorySubjects } from "./subjects.ts";

function outcomeOf(check: Promise<void>): Promise<unknown> {
  return check.then(
    () => "passed",
    (error: unknown) => error,
  );
}

/** A channel whose loadSince results go through `change`, the way a backend with another cursor scheme returns them. */
function withLoadSince(change: (loaded: { updates: readonly Uint8Array[]; cursor: string }, call: number) => { updates: readonly Uint8Array[]; cursor: string }): UpdateChannelSubject {
  const reference = memorySubjects().updates;
  return {
    ...reference,
    async open(documentId, role) {
      const channel: UpdateChannel = await reference.open(documentId, role);
      let calls = 0;
      return Object.assign(Object.create(channel) as UpdateChannel, {
        loadSince: async (cursor: string | null) => change(await channel.loadSince(cursor), ++calls),
      });
    },
  };
}

describe("rules allow what the contract allows", () => {
  const cursorForward = updateChannelRules.find((rule) => rule.id === "cursor-forward")!;

  it("cursor-forward passes a backend that returns an empty diff when nothing is new", async () => {
    const subject = withLoadSince((loaded) => (loaded.updates.length === 0 ? { ...loaded, updates: [new Uint8Array([0, 0])] } : loaded));
    expect(await outcomeOf(cursorForward.check(subject, ruleContext(cursorForward.id, { timeoutMs: 500 })))).toBe("passed");
  });

  it("cursor-forward passes a backend that once returns its compacted update again", async () => {
    let everything: readonly Uint8Array[] = [];
    const subject = withLoadSince((loaded, call) => {
      if (call === 1) everything = loaded.updates;
      return call === 3 ? { ...loaded, updates: [Y.mergeUpdates([...everything])] } : loaded;
    });
    expect(await outcomeOf(cursorForward.check(subject, ruleContext(cursorForward.id, { timeoutMs: 500 })))).toBe("passed");
  });

  it("no-access passes a store that answers null for a missing document, to anyone (the rule never loads a missing id)", async () => {
    const reference = memorySubjects().documents;
    const subject: DocumentStoreSubject = {
      ...reference,
      async open(role) {
        const store: DocumentStore = await reference.open(role);
        if (role !== "outsider") return store;
        // Hides whether a document exists: a missing id loads as null for everyone.
        const editor = await reference.open("editor");
        return { ...store, load: async (documentId) => ((await editor.load(documentId)) === null ? null : store.load(documentId)) };
      },
    };
    const noAccess = documentStoreRules.find((rule) => rule.id === "no-access")!;
    expect(await outcomeOf(noAccess.check(subject, ruleContext(noAccess.id, { timeoutMs: 500 })))).toBe("passed");
  });

  it("no-access passes a store that loads an existing document as null for a client without access (a 404 that hides it)", async () => {
    const reference = memorySubjects().documents;
    const subject: DocumentStoreSubject = {
      ...reference,
      async open(role) {
        const store: DocumentStore = await reference.open(role);
        if (role !== "outsider") return store;
        // Like an HTTP adapter whose backend answers 404 to a client without access, which `load` turns into null.
        return {
          ...store,
          load: (documentId) =>
            store.load(documentId).catch((error: unknown) => {
              if (isBackendError(error) && (error.kind === "forbidden" || error.kind === "not-found")) return null;
              throw error;
            }),
        };
      },
    };
    const noAccess = documentStoreRules.find((rule) => rule.id === "no-access")!;
    expect(await outcomeOf(noAccess.check(subject, ruleContext(noAccess.id, { timeoutMs: 500 })))).toBe("passed");
  });
});
