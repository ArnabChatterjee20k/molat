// The CommentStore rules from docs/backend/optional-stores.md, as checks. Experimental, like the store.
import { commentLimits, isAnchorId, type CommentAnchor, type CommentStore, type CommentThread } from "@molat/backend";
import { canOpen, type CommentStoreSubject, type Rule, type RuleContext } from "./subject.ts";
import { describe, expectBackendError, expectHiddenOrRefused, expectThat, skipRule, succeeds } from "./support.ts";

type CommentRule = Rule<CommentStoreSubject>;

const anchor: CommentAnchor = { quote: " the quoted words ", blockId: "b1" };

/** Ids that must find nothing, among them names a plain object would resolve to something built in. */
const idsWithNoThread = ["no-such-thread", "constructor", "__proto__", "toString", "hasOwnProperty"];

async function threadOf(store: CommentStore, documentId: string, body: string, context: RuleContext): Promise<CommentThread> {
  return succeeds(store.create(documentId, anchor, body), "create", context.timeoutMs);
}

const createsThread: CommentRule = {
  id: "creates-thread",
  title: "create stores the anchor as given, with a fresh id the comment mark can carry, and the first comment",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    const first = await threadOf(store, documentId, "first", context);
    const second = await threadOf(store, documentId, "second", context);
    expectThat(isAnchorId(first.id), `create returned the thread id ${describe(first.id)}, which a comment mark can't carry (1 to 64 of A-Z a-z 0-9 _ -)`);
    expectThat(first.id !== second.id, "two creates returned the same thread id");
    expectThat(first.documentId === documentId, "create returned a thread of another document");
    expectThat(first.anchor.quote === anchor.quote && first.anchor.blockId === anchor.blockId, `create returned the anchor ${describe(first.anchor)}, not the one given`);
    expectThat(first.isResolved === false, "a new thread is already resolved");
    expectThat(first.comments.length === 1 && first.comments[0]!.body === "first", "a new thread doesn't hold exactly its first comment");
    const comment = first.comments[0]!;
    expectThat(typeof comment.id === "string" && comment.id !== "", "the first comment has no id");
    expectThat(typeof comment.author?.id === "string" && typeof comment.author.kind === "string", "the first comment has no author");
    expectThat(typeof comment.createdAt === "number" && Number.isFinite(comment.createdAt), "the first comment has no createdAt");
  },
};

const readsThreads: CommentRule = {
  id: "reads-threads",
  title: "list returns this document's threads only, and get returns a thread by its id",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    const elsewhere = context.documentId();
    const mine = await threadOf(store, documentId, "mine", context);
    const other = await threadOf(store, elsewhere, "other", context);
    const listed = await succeeds(store.list(documentId), "list", context.timeoutMs);
    expectThat(listed.length === 1 && listed[0]!.id === mine.id, `list returned ${listed.length} thread(s) for a document with one`);
    expectThat((await succeeds(store.list(context.documentId()), "list", context.timeoutMs)).length === 0, "list of a document without threads isn't empty");
    const got = await succeeds(store.get(mine.id), "get", context.timeoutMs);
    expectThat(got?.id === mine.id && got.documentId === documentId && got.anchor.quote === anchor.quote, `get returned ${describe(got)}, not the thread`);
    const gotOther = await succeeds(store.get(other.id), "get", context.timeoutMs);
    expectThat(gotOther?.documentId === elsewhere, "get returned a thread of another document");
  },
};

const missingThread: CommentRule = {
  id: "missing-thread",
  title: "get of a thread that doesn't exist resolves with null, for any id, including names a plain object would resolve",
  async check(subject, context) {
    const store = await subject.open("editor");
    for (const id of idsWithNoThread) {
      const found = await succeeds(store.get(id), `get(${JSON.stringify(id)}) of a missing thread`, context.timeoutMs);
      expectThat(found === null, `get(${JSON.stringify(id)}) of a missing thread returned ${describe(found)}, not null`);
    }
  },
};

const mutatesMissingThread: CommentRule = {
  id: "missing-thread-mutations",
  title: "reply and resolve on a thread that doesn't exist reject with not-found, and create nothing",
  async check(subject, context) {
    const store = await subject.open("editor");
    for (const id of ["no-such-thread", "constructor"]) {
      await expectBackendError(store.reply(id, "hello"), "not-found", `reply to the missing thread ${JSON.stringify(id)}`, context.timeoutMs);
      await expectBackendError(store.resolve(id, true), "not-found", `resolve of the missing thread ${JSON.stringify(id)}`, context.timeoutMs);
      expectThat((await succeeds(store.get(id), "get", context.timeoutMs)) === null, `a reply or resolve on the missing thread ${JSON.stringify(id)} created it`);
    }
  },
};

const repliesAndResolves: CommentRule = {
  id: "replies-and-resolves",
  title: "reply adds a comment at the end, and resolve sets and clears isResolved",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    const thread = await threadOf(store, documentId, "first", context);
    const reply = await succeeds(store.reply(thread.id, "second"), "reply", context.timeoutMs);
    await succeeds(store.reply(thread.id, "third"), "reply", context.timeoutMs);
    expectThat(reply.body === "second" && reply.id !== thread.comments[0]!.id, "reply returned another comment than the one it stored");
    await succeeds(store.resolve(thread.id, true), "resolve", context.timeoutMs);
    const resolved = await succeeds(store.get(thread.id), "get", context.timeoutMs);
    expectThat(
      resolved?.comments.map((comment) => comment.body).join("|") === "first|second|third",
      `comments are ${describe(resolved?.comments.map((comment) => comment.body))}, not first, second, third (oldest first)`,
    );
    expectThat(resolved.isResolved === true, "resolve(true) didn't resolve the thread");
    await succeeds(store.resolve(thread.id, false), "resolve", context.timeoutMs);
    const reopened = await succeeds(store.get(thread.id), "get", context.timeoutMs);
    expectThat(reopened?.isResolved === false, "resolve(false) didn't reopen the thread");
    const listed = await succeeds(store.list(documentId), "list", context.timeoutMs);
    expectThat(listed[0]?.comments.length === 3, "list doesn't show the replies");
  },
};

const deletesAndRestores: CommentRule = {
  id: "deletes-and-restores",
  title: "delete takes a thread out of get and list, refuses replies to it, and brings it back as it was; twice is no error; a thread that never was is not-found",
  async check(subject, context) {
    const store = await subject.open("editor");
    if (!store.delete) skipRule("the store has no delete");
    const remove = (threadId: string, isDeleted: boolean) => store.delete!(threadId, isDeleted);
    const documentId = context.documentId();
    const thread = await threadOf(store, documentId, "first", context);
    const other = await threadOf(store, documentId, "other", context);
    await succeeds(store.reply(thread.id, "second"), "reply", context.timeoutMs);
    await succeeds(store.resolve(thread.id, true), "resolve", context.timeoutMs);
    const before = (await succeeds(store.get(thread.id), "get", context.timeoutMs))!;

    await succeeds(remove(thread.id, true), "delete", context.timeoutMs);
    expectThat((await succeeds(store.get(thread.id), "get of a deleted thread", context.timeoutMs)) === null, "get still returns a deleted thread");
    const left = await succeeds(store.list(documentId), "list", context.timeoutMs);
    expectThat(left.length === 1 && left[0]!.id === other.id, `list returned ${left.length} thread(s) after one of two was deleted`);
    await expectBackendError(store.reply(thread.id, "late"), "not-found", "reply to a deleted thread", context.timeoutMs);
    await expectBackendError(store.resolve(thread.id, false), "not-found", "resolve of a deleted thread", context.timeoutMs);
    // Asked again when the first answer got lost.
    await succeeds(remove(thread.id, true), "a second delete", context.timeoutMs);

    await succeeds(remove(thread.id, false), "bringing a deleted thread back", context.timeoutMs);
    await succeeds(remove(thread.id, false), "bringing it back a second time", context.timeoutMs);
    const after = await succeeds(store.get(thread.id), "get", context.timeoutMs);
    const told = (each: CommentThread | null) => each && JSON.stringify([each.anchor.quote, each.anchor.blockId, each.isResolved, each.comments.map(({ id, author, body, createdAt }) => [id, author.kind, author.id, body, createdAt])]);
    expectThat(told(after) === told(before), `a thread that was brought back is ${describe(after)}, not as it was`);
    expectThat((await succeeds(store.list(documentId), "list", context.timeoutMs)).length === 2, "list doesn't show a thread that was brought back");

    for (const id of ["no-such-thread", "constructor"]) {
      for (const isDeleted of [true, false]) await expectBackendError(remove(id, isDeleted), "not-found", `delete(${JSON.stringify(id)}, ${isDeleted}) of a missing thread`, context.timeoutMs);
    }
  },
};

async function expectNothingStored(store: CommentStore, documentId: string, threadId: string | undefined, context: RuleContext, what: string): Promise<void> {
  const listed = await succeeds(store.list(documentId), "list", context.timeoutMs);
  expectThat(listed.length === (threadId === undefined ? 0 : 1), `${what} was refused, but it was stored anyway`);
  if (threadId !== undefined) expectThat(listed[0]!.comments.length === 1, `${what} was refused, but it was stored anyway`);
}

const capsStrings: CommentRule = {
  id: "caps",
  title: "a body, quote or block id over its cap is refused with too-large and not stored; one at the cap is stored; an empty body is invalid",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    const { maxBodyChars, maxQuoteChars, maxBlockIdChars } = commentLimits;
    await expectBackendError(store.create(documentId, anchor, "x".repeat(maxBodyChars + 1)), "too-large", "create with a body one over the cap", context.timeoutMs);
    await expectBackendError(store.create(documentId, { ...anchor, quote: "x".repeat(maxQuoteChars + 1) }, "body"), "too-large", "create with a quote one over the cap", context.timeoutMs);
    await expectBackendError(store.create(documentId, { ...anchor, blockId: "x".repeat(maxBlockIdChars + 1) }, "body"), "too-large", "create with a block id one over the cap", context.timeoutMs);
    await expectBackendError(store.create(documentId, anchor, ""), "invalid", "create with an empty body", context.timeoutMs);
    await expectNothingStored(store, documentId, undefined, context, "a create over a cap or with an empty body");

    const atCap = await succeeds(store.create(documentId, { quote: "q".repeat(maxQuoteChars), blockId: "i".repeat(maxBlockIdChars) }, "b".repeat(maxBodyChars)), "create at the caps", context.timeoutMs);
    expectThat(
      atCap.comments[0]!.body.length === maxBodyChars && atCap.anchor.quote.length === maxQuoteChars && atCap.anchor.blockId.length === maxBlockIdChars,
      "a body, a quote and a block id exactly at their caps were not stored whole",
    );
    await expectBackendError(store.reply(atCap.id, "x".repeat(maxBodyChars + 1)), "too-large", "reply with a body one over the cap", context.timeoutMs);
    await expectBackendError(store.reply(atCap.id, ""), "invalid", "reply with an empty body", context.timeoutMs);
    await expectNothingStored(store, documentId, atCap.id, context, "a reply over the cap or empty");
  },
};

/** A thread made by the editor, which a client without the right to comment then tries to change. */
async function sharedThread(subject: CommentStoreSubject, context: RuleContext) {
  const editor = await subject.open("editor");
  const documentId = context.documentId();
  const thread = await threadOf(editor, documentId, "shared", context);
  return { documentId, thread, editor };
}

const readOnly: CommentRule = {
  id: "read-only",
  title: "a reader can list and get threads, but create, reply, resolve and delete are refused with forbidden and change nothing",
  appliesTo: (subject) => canOpen(subject, "reader"),
  async check(subject, context) {
    const { documentId, thread, editor } = await sharedThread(subject, context);
    const reader = await subject.open("reader");
    expectThat((await succeeds(reader.list(documentId), "a reader's list", context.timeoutMs)).length === 1, "a reader can't list the document's threads");
    expectThat((await succeeds(reader.get(thread.id), "a reader's get", context.timeoutMs))?.id === thread.id, "a reader can't get a thread");
    await expectBackendError(reader.create(documentId, anchor, "x"), "forbidden", "a reader's create", context.timeoutMs);
    await expectBackendError(reader.reply(thread.id, "x"), "forbidden", "a reader's reply", context.timeoutMs);
    await expectBackendError(reader.resolve(thread.id, true), "forbidden", "a reader's resolve", context.timeoutMs);
    if (reader.delete) await expectBackendError(reader.delete(thread.id, true), "forbidden", "a reader's delete", context.timeoutMs);
    const after = await succeeds(editor.list(documentId), "list", context.timeoutMs);
    expectThat(
      after.length === 1 && after[0]!.comments.length === 1 && after[0]!.isResolved === false,
      "a reader's write was refused with forbidden, but the thread changed anyway",
    );
  },
};

const noAccess: CommentRule = {
  id: "no-access",
  title: "a signed-in client without access can't read or change a document's threads: list, create, reply, resolve and delete are refused with forbidden (or not-found), get is refused or returns null, and nothing changes",
  appliesTo: (subject) => canOpen(subject, "outsider"),
  async check(subject, context) {
    const { documentId, thread, editor } = await sharedThread(subject, context);
    const store = await subject.open("outsider");
    const refused = ["forbidden", "not-found"] as const;
    await expectBackendError(store.list(documentId), refused, "list by a signed-in client without access", context.timeoutMs);
    await expectHiddenOrRefused(store.get(thread.id), refused, "get by a signed-in client without access", context.timeoutMs);
    await expectBackendError(store.create(documentId, anchor, "x"), refused, "create by a signed-in client without access", context.timeoutMs);
    await expectBackendError(store.reply(thread.id, "x"), refused, "reply by a signed-in client without access", context.timeoutMs);
    await expectBackendError(store.resolve(thread.id, true), refused, "resolve by a signed-in client without access", context.timeoutMs);
    if (store.delete) await expectBackendError(store.delete(thread.id, true), refused, "delete by a signed-in client without access", context.timeoutMs);
    const after = await succeeds(editor.list(documentId), "list", context.timeoutMs);
    expectThat(
      after.length === 1 && after[0]!.comments.length === 1 && after[0]!.isResolved === false,
      "a write by a client without access was refused, but the thread changed anyway",
    );
  },
};

const signedOut: CommentRule = {
  id: "signed-out",
  title: "a client with no or invalid credentials gets unauthorized from every call, and changes nothing",
  appliesTo: (subject) => canOpen(subject, "signed-out"),
  async check(subject, context) {
    const { documentId, thread, editor } = await sharedThread(subject, context);
    const store = await subject.open("signed-out");
    const what = "with no or invalid credentials";
    await expectBackendError(store.list(documentId), "unauthorized", `list ${what}`, context.timeoutMs);
    await expectBackendError(store.get(thread.id), "unauthorized", `get ${what}`, context.timeoutMs);
    await expectBackendError(store.create(documentId, anchor, "x"), "unauthorized", `create ${what}`, context.timeoutMs);
    await expectBackendError(store.reply(thread.id, "x"), "unauthorized", `reply ${what}`, context.timeoutMs);
    await expectBackendError(store.resolve(thread.id, true), "unauthorized", `resolve ${what}`, context.timeoutMs);
    if (store.delete) await expectBackendError(store.delete(thread.id, true), "unauthorized", `delete ${what}`, context.timeoutMs);
    const after = await succeeds(editor.list(documentId), "list", context.timeoutMs);
    expectThat(after.length === 1 && after[0]!.comments.length === 1 && after[0]!.isResolved === false, `a write ${what} was refused, but the thread changed anyway`);
  },
};

/** Every CommentStore rule, in the order the docs list them. */
export const commentStoreRules: readonly CommentRule[] = [
  createsThread,
  readsThreads,
  missingThread,
  mutatesMissingThread,
  repliesAndResolves,
  deletesAndRestores,
  capsStrings,
  readOnly,
  noAccess,
  signedOut,
];
