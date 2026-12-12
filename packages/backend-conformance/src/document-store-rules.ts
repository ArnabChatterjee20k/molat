// The DocumentStore rules from docs/backend/document-store.md, as checks.
import { isBackendError } from "@molat/backend";
import type { Doc } from "@molat/engine";
import { canOpen, type DocumentStoreSubject, type Rule } from "./subject.ts";
import { ConformanceFailure, describe, expectBackendError, expectThat, settles, succeeds } from "./support.ts";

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

const createsDrafts: DocumentRule = {
  id: "creates-drafts",
  title: "create stores a new document under a fresh id, which load then returns",
  async check(subject, context) {
    const store = await subject.open("editor");
    if (!store.create) return;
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
  },
};

const unauthorized: DocumentRule = {
  id: "unauthorized",
  title: "a client without access gets unauthorized from load and save",
  appliesTo: (subject) => canOpen(subject, "stranger"),
  async check(subject, context) {
    const store = await subject.open("stranger");
    await expectBackendError(store.load(context.documentId()), "unauthorized", "a stranger's load", context.timeoutMs);
    await expectBackendError(store.save(context.documentId(), paragraph("x"), null), "unauthorized", "a stranger's save", context.timeoutMs);
  },
};

/** Every DocumentStore rule, in the order the docs list them. */
export const documentStoreRules: readonly DocumentRule[] = [missing, createOnce, versions, atomicSave, createsDrafts, survivesRestart, readOnly, unauthorized];
