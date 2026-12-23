// The AssetStore rules from docs/backend/optional-stores.md, as checks.
import type { AssetStore } from "@molat/backend";
import { canOpen, type AssetStoreSubject, type Rule, type RuleContext } from "./subject.ts";
import { describe, expectBackendError, expectThat, skipRule, succeeds } from "./support.ts";

type AssetRule = Rule<AssetStoreSubject>;

const fileOf = (subject: AssetStoreSubject): Blob => subject.file?.() ?? new Blob(["Region,Sales\nNorth,1\n"], { type: "text/csv" });

async function upload(store: AssetStore, subject: AssetStoreSubject, documentId: string, context: RuleContext): Promise<string> {
  const { url } = await succeeds(store.upload(fileOf(subject), { documentId, name: "sales.csv" }), "upload", context.timeoutMs);
  return url;
}

async function expectStored(subject: AssetStoreSubject, url: string, what: string, context: RuleContext): Promise<void> {
  const expected = new Uint8Array(await fileOf(subject).arrayBuffer());
  const bytes = await succeeds(subject.read(url), `reading ${what}`, context.timeoutMs);
  expectThat(bytes !== null && bytes.length === expected.length && bytes.every((byte, index) => byte === expected[index]), `${what} can't be read back as it was uploaded`);
}

/** The store's `remove`, as a function; skips the rule when it has none. */
function removeOf(store: AssetStore): NonNullable<AssetStore["remove"]> {
  if (!store.remove) skipRule("the store has no remove");
  return (url, context) => store.remove!(url, context);
}

const storesUpload: AssetRule = {
  id: "stores-upload",
  title: "upload resolves with an http(s) address the file can be read at",
  async check(subject, context) {
    const store = await subject.open("editor");
    const url = await upload(store, subject, context.documentId(), context);
    expectThat(typeof url === "string" && /^https?:\/\//.test(url), `upload returned the address ${describe(url)}, not an http(s) one`);
    await expectStored(subject, url, "an uploaded file", context);
  },
};

const removesUpload: AssetRule = {
  id: "removes-upload",
  title: "remove deletes that upload only, also when another upload has the same bytes, and removing it again is no error",
  async check(subject, context) {
    const store = await subject.open("editor");
    const remove = removeOf(store);
    const documentId = context.documentId();
    const dropped = await upload(store, subject, documentId, context);
    const kept = await upload(store, subject, documentId, context);
    await succeeds(remove(dropped, { documentId }), "remove of a fresh upload", context.timeoutMs);
    expectThat((await succeeds(subject.read(dropped), "reading a removed file", context.timeoutMs)) === null, "a removed file can still be read");
    await expectStored(subject, kept, "another upload of the same bytes", context);
    await succeeds(remove(dropped, { documentId }), "remove of a file that is already gone", context.timeoutMs);
  },
};

const removeChecked: AssetRule = {
  id: "remove-checked",
  title: "remove refuses an address that upload didn't return for this document, and deletes nothing",
  async check(subject, context) {
    const store = await subject.open("editor");
    const remove = removeOf(store);
    const url = await upload(store, subject, context.documentId(), context);
    const documentId = context.documentId();
    const refusals = ["forbidden", "invalid", "not-found"] as const;
    await expectBackendError(remove(url, { documentId }), refusals, "remove of another document's file", context.timeoutMs);
    await expectStored(subject, url, "another document's file", context);
    await expectBackendError(remove("https://elsewhere.example/sales.csv", { documentId }), refusals, "remove of an address of another site", context.timeoutMs);
  },
};

/** A client that may not write: its upload is refused, and so is its removal of an editor's upload. */
async function expectNoWriting(subject: AssetStoreSubject, role: "reader" | "outsider" | "signed-out", kinds: readonly ("forbidden" | "not-found" | "unauthorized")[], who: string, context: RuleContext): Promise<void> {
  const documentId = context.documentId();
  const editors = await subject.open("editor");
  const url = await upload(editors, subject, documentId, context);
  const store = await subject.open(role);
  await expectBackendError(store.upload(fileOf(subject), { documentId, name: "sales.csv" }), kinds, `${who} upload`, context.timeoutMs);
  if (!store.remove) return;
  await expectBackendError(store.remove(url, { documentId }), kinds, `${who} remove`, context.timeoutMs);
  await expectStored(subject, url, "a file whose removal was refused", context);
}

const readOnly: AssetRule = {
  id: "read-only",
  title: "a reader's upload and remove are refused with forbidden",
  appliesTo: (subject) => canOpen(subject, "reader"),
  check: (subject, context) => expectNoWriting(subject, "reader", ["forbidden"], "a reader's", context),
};

const noAccess: AssetRule = {
  id: "no-access",
  title: "upload and remove by a signed-in client without access are refused with forbidden or not-found",
  appliesTo: (subject) => canOpen(subject, "outsider"),
  check: (subject, context) => expectNoWriting(subject, "outsider", ["forbidden", "not-found"], "an outsider's", context),
};

const signedOut: AssetRule = {
  id: "signed-out",
  title: "upload and remove without valid credentials are refused with unauthorized",
  appliesTo: (subject) => canOpen(subject, "signed-out"),
  check: (subject, context) => expectNoWriting(subject, "signed-out", ["unauthorized"], "a signed-out client's", context),
};

export const assetStoreRules: readonly AssetRule[] = [storesUpload, removesUpload, removeChecked, readOnly, noAccess, signedOut];
