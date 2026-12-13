// The DocumentStore rules from docs/backend/document-store.md, as checks.
import { isBackendError, type BackendErrorKind } from "@molat/backend";
import type { Doc } from "@molat/engine";
import { canOpen, type DocumentStoreSubject, type Rule, type RuleContext } from "./subject.ts";
import { ConformanceFailure, describe, expectBackendError, expectThat, settles, skipRule, succeeds } from "./support.ts";

type DocumentRule = Rule<DocumentStoreSubject>;

function paragraph(text: string): Doc {
  return { blocks: [{ id: "b1", type: "paragraph", content: [{ text }] }] };
}

function textOf(doc: Doc): string {
  return JSON.stringify(doc.blocks);
}

const missing: DocumentRule = {
  id: "missing",
  title: "loading a document that doesn't exist returns null",
  async check(subject, context) {
    const store = await subject.open("editor");
    const loaded = await succeeds(store.load(context.documentId()), "load", context.timeoutMs);
    expectThat(loaded === null, `load of a missing document returned ${describe(loaded)}, not null`);
  },
};

const createOnce: DocumentRule = {
  id: "create-once",
  title: "save with a null base creates the document, and only once",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    const { version } = await succeeds(store.save(documentId, paragraph("first"), null), "save (create)", context.timeoutMs);
    expectThat(typeof version === "string", "save returned no version");
    const loaded = await succeeds(store.load(documentId), "load", context.timeoutMs);
    expectThat(loaded !== null && loaded.version === version, "load after a create doesn't return the version save gave");
    expectThat(textOf(loaded.doc) === textOf(paragraph("first")), "load after a create returns another document");
    await expectBackendError(store.save(documentId, paragraph("second"), null), "conflict", "a second create of the same document", context.timeoutMs);
  },
};

const versions: DocumentRule = {
  id: "versions",
  title: "save on the current version replaces it; save on an older version is a conflict",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    const first = await succeeds(store.save(documentId, paragraph("one"), null), "save", context.timeoutMs);
    const second = await succeeds(store.save(documentId, paragraph("two"), first.version), "save", context.timeoutMs);
    expectThat(second.version !== first.version, "a save didn't change the version");
    const loaded = await succeeds(store.load(documentId), "load", context.timeoutMs);
    expectThat(loaded?.version === second.version && textOf(loaded.doc) === textOf(paragraph("two")), "load doesn't return the latest save");
    await expectBackendError(store.save(documentId, paragraph("three"), first.version), "conflict", "a save on an older version", context.timeoutMs);
    const after = await succeeds(store.load(documentId), "load", context.timeoutMs);
    expectThat(textOf(after!.doc) === textOf(paragraph("two")), "a refused save changed the document");
  },
};

const atomicSave: DocumentRule = {
  id: "atomic-save",
  title: "of several saves on the same version, exactly one succeeds",
  async check(subject, context) {
    const stores = await Promise.all([0, 1, 2, 3, 4].map(() => subject.open("editor")));
    const documentId = context.documentId();
    const { version } = await succeeds(stores[0]!.save(documentId, paragraph("base"), null), "save", context.timeoutMs);
    const outcomes = await Promise.allSettled(stores.map((store, index) => settles(store.save(documentId, paragraph(`writer ${index}`), version), "save", context.timeoutMs)));
    const succeeded = outcomes.filter((outcome) => outcome.status === "fulfilled").length;
    expectThat(succeeded === 1, `${succeeded} of 5 saves on the same version succeeded; exactly one may`);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") {
        if (outcome.reason instanceof ConformanceFailure) throw outcome.reason;
        expectThat(isBackendError(outcome.reason) && outcome.reason.kind === "conflict", `a losing save rejected with ${describe(outcome.reason)}, not conflict`);
      }
    }
  },
};

const saveNeedsDocument: DocumentRule = {
  id: "save-needs-document",
  title: "save on a version of a document that doesn't exist rejects with conflict or not-found, and creates nothing",
  async check(subject, context) {
    const store = await subject.open("editor");
    const elsewhere = context.documentId();
    const { version } = await succeeds(store.save(elsewhere, paragraph("elsewhere"), null), "save", context.timeoutMs);
    const documentId = context.documentId();
    await expectBackendError(store.save(documentId, paragraph("x"), version), ["conflict", "not-found"], "a save on a version of a missing document", context.timeoutMs);
    const after = await succeeds(store.load(documentId), "load", context.timeoutMs);
    expectThat(after === null, "a save on a version of a missing document created it");
  },
};

const createsDrafts: DocumentRule = {
  id: "creates-drafts",
  title: "create stores a new document under a fresh id, which load then returns",
  async check(subject, context) {
    const store = await subject.open("editor");
    if (!store.create) skipRule("the store has no create");
    const first = await succeeds(store.create(paragraph("draft one")), "create", context.timeoutMs);
    const second = await succeeds(store.create(paragraph("draft two")), "create", context.timeoutMs);
    expectThat(typeof first.documentId === "string" && first.documentId !== "", "create returned no documentId");
    expectThat(first.documentId !== second.documentId, "two creates returned the same documentId, so one draft replaced the other");
    const loaded = await succeeds(store.load(first.documentId), "load of a created document", context.timeoutMs);
    expectThat(loaded !== null && loaded.version === first.version, "a created document can't be loaded with the version create returned");
    expectThat(textOf(loaded.doc) === textOf(paragraph("draft one")), "a created document loads with other content");
  },
};

const survivesRestart: DocumentRule = {
  id: "survives-restart",
  title: "a saved document survives a restart of the backend",
  appliesTo: (subject) => subject.restart !== undefined,
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    const { version } = await succeeds(store.save(documentId, paragraph("kept"), null), "save", context.timeoutMs);
    await succeeds(subject.restart!(), "restart", context.timeoutMs * 2);
    const loaded = await succeeds((await subject.open("editor")).load(documentId), "load after restart", context.timeoutMs);
    expectThat(loaded?.version === version, "a saved document was lost or changed by a restart");
  },
};

const readOnly: DocumentRule = {
  id: "read-only",
  title: "a reader's load says isReadOnly, and its save is refused with forbidden",
  appliesTo: (subject) => canOpen(subject, "reader"),
  async check(subject, context) {
    const documentId = context.documentId();
    const { version } = await succeeds((await subject.open("editor")).save(documentId, paragraph("shared"), null), "save", context.timeoutMs);
    const reader = await subject.open("reader");
    const loaded = await succeeds(reader.load(documentId), "a reader's load", context.timeoutMs);
    expectThat(loaded?.isReadOnly === true, "a reader's load doesn't say isReadOnly");
    await expectBackendError(reader.save(documentId, paragraph("changed"), version), "forbidden", "a reader's save", context.timeoutMs);
    const after = await succeeds((await subject.open("editor")).load(documentId), "load", context.timeoutMs);
    expectThat(
      after?.version === version && textOf(after.doc) === textOf(paragraph("shared")),
      "a reader's save was refused with forbidden, but the document changed anyway",
    );
  },
};

/** The editor's document, which a client without access then tries to load and overwrite. */
async function someoneElsesDocument(subject: DocumentStoreSubject, context: RuleContext) {
  const documentId = context.documentId();
  const editor = await subject.open("editor");
  const { version } = await succeeds(editor.save(documentId, paragraph("private"), null), "save", context.timeoutMs);
  return { documentId, version, editor };
}

/**
 * A load the client may not see: rejected with one of `kinds`, or null, which is how a backend that hides which documents
 * exist answers (its 404 becomes null: document-store.md rule 6). Returning the document fails.
 */
async function expectHiddenOrRefused(load: Promise<unknown>, kinds: readonly BackendErrorKind[], what: string, ms: number): Promise<void> {
  const expected = `should reject with ${kinds.map((kind) => `"${kind}"`).join(" or ")}, or return null`;
  let loaded: unknown;
  try {
    loaded = await settles(load, what, ms);
  } catch (error) {
    if (error instanceof ConformanceFailure) throw error;
    expectThat(isBackendError(error), `${what} ${expected}, but rejected with ${describe(error)}`);
    expectThat(kinds.includes(error.kind), `${what} ${expected}, but rejected with "${error.kind}"`);
    return;
  }
  expectThat(loaded === null, `${what} ${expected}, but returned the document`);
}

const noAccess: DocumentRule = {
  id: "no-access",
  title: "a signed-in client without access can't read or overwrite someone else's document: load is refused or returns null, save gets forbidden (or not-found), and nothing changes",
  appliesTo: (subject) => canOpen(subject, "outsider"),
  async check(subject, context) {
    const { documentId, version, editor } = await someoneElsesDocument(subject, context);
    const store = await subject.open("outsider");
    const refused = ["forbidden", "not-found"] as const;
    await expectHiddenOrRefused(store.load(documentId), refused, "load by a signed-in client without access", context.timeoutMs);
    await expectBackendError(store.save(documentId, paragraph("x"), version), refused, "save by a signed-in client without access", context.timeoutMs);
    const after = await succeeds(editor.load(documentId), "load", context.timeoutMs);
    expectThat(
      after?.version === version && textOf(after.doc) === textOf(paragraph("private")),
      "a save by a client without access was refused, but the document changed anyway",
    );
  },
};

const signedOut: DocumentRule = {
  id: "signed-out",
  title: "a client with no or invalid credentials gets unauthorized from load, save and create, and changes nothing",
  appliesTo: (subject) => canOpen(subject, "signed-out"),
  async check(subject, context) {
    const { documentId, version, editor } = await someoneElsesDocument(subject, context);
    const store = await subject.open("signed-out");
    await expectBackendError(store.load(documentId), "unauthorized", "load with no or invalid credentials", context.timeoutMs);
    await expectBackendError(store.save(documentId, paragraph("x"), version), "unauthorized", "save with no or invalid credentials", context.timeoutMs);
    const fresh = context.documentId();
    await expectBackendError(store.save(fresh, paragraph("x"), null), "unauthorized", "create with no or invalid credentials", context.timeoutMs);
    const after = await succeeds(editor.load(documentId), "load", context.timeoutMs);
    expectThat(
      after?.version === version && textOf(after.doc) === textOf(paragraph("private")),
      "a save with no or invalid credentials was refused, but the document changed anyway",
    );
    const created = await succeeds(editor.load(fresh), "load", context.timeoutMs);
    expectThat(created === null, "a create with no or invalid credentials was refused, but the document was stored anyway");
  },
};

/** Every DocumentStore rule, in the order the docs list them. */
export const documentStoreRules: readonly DocumentRule[] = [
  missing,
  createOnce,
  versions,
  saveNeedsDocument,
  atomicSave,
  createsDrafts,
  survivesRestart,
  readOnly,
  noAccess,
  signedOut,
];
