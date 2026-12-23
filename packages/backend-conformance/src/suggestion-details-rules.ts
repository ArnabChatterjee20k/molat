// The SuggestionDetailsStore rules from docs/backend/optional-stores.md, as checks. Experimental, like the store.
import { suggestionDetailsLimits, type SuggestionDetailsInput, type SuggestionDetailsStore } from "@molat/backend";
import { canOpen, type Rule, type RuleContext, type SuggestionDetailsStoreSubject } from "./subject.ts";
import { describe, expectBackendError, expectHiddenOrRefused, expectThat, succeeds } from "./support.ts";

type DetailsRule = Rule<SuggestionDetailsStoreSubject>;

const full: SuggestionDetailsInput = { kind: "Stronger verb", reason: "shorter", alternatives: ["one", "two"], skill: "tighten" };

/** Ids that must find nothing, among them names a plain object would resolve to something built in. */
const idsWithNoDetails = ["s-none", "constructor", "__proto__", "toString", "hasOwnProperty"];

const storesDetails: DetailsRule = {
  id: "stores-details",
  title: "put stores the kind, reason, alternatives and skill, and get and list return them with the id and a createdAt",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    const put = await succeeds(store.put(documentId, "s-1", full), "put", context.timeoutMs);
    const got = await succeeds(store.get(documentId, "s-1"), "get", context.timeoutMs);
    for (const [what, details] of [["put", put], ["get", got]] as const) {
      expectThat(details?.suggestion === "s-1", `${what} returned details of ${describe(details?.suggestion)}, not s-1`);
      expectThat(details.reason === "shorter" && details.skill === "tighten", `${what} returned ${describe(details)}, not the reason and skill given`);
      expectThat(details.kind === full.kind, `${what} returned the kind ${describe(details.kind)}, not the one given`);
      expectThat(describe(details.alternatives) === describe(full.alternatives), `${what} returned the alternatives ${describe(details.alternatives)}, not the ones given, in order`);
      expectThat(typeof details.createdAt === "number" && Number.isFinite(details.createdAt), `${what} returned no createdAt`);
    }
    await succeeds(store.put(documentId, "s-2", {}), "put with no fields", context.timeoutMs);
    const bare = await succeeds(store.get(documentId, "s-2"), "get", context.timeoutMs);
    expectThat(bare !== null && bare.alternatives.length === 0 && bare.kind === undefined && bare.reason === undefined && bare.skill === undefined, `details put with no fields came back as ${describe(bare)}`);
    const listed = await succeeds(store.list(documentId), "list", context.timeoutMs);
    expectThat(listed.map((details) => details.suggestion).sort().join() === "s-1,s-2", `list returned ${describe(listed.map((details) => details.suggestion))}, not s-1 and s-2`);
  },
};

const missingDetails: DetailsRule = {
  id: "missing-details",
  title: "get of a suggestion without details resolves with null, for any id, including names a plain object would resolve",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    for (const id of idsWithNoDetails) {
      const found = await succeeds(store.get(documentId, id), `get(${JSON.stringify(id)}) without details`, context.timeoutMs);
      expectThat(found === null, `get(${JSON.stringify(id)}) without details returned ${describe(found)}, not null`);
    }
    expectThat((await succeeds(store.list(documentId), "list", context.timeoutMs)).length === 0, "list of a document without details isn't empty");
  },
};

const replacesDetails: DetailsRule = {
  id: "put-replaces",
  title: "put replaces the earlier details of the id: a field left out is cleared",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    await succeeds(store.put(documentId, "s-1", full), "put", context.timeoutMs);
    await succeeds(store.put(documentId, "s-1", { reason: "clearer" }), "put", context.timeoutMs);
    const got = await succeeds(store.get(documentId, "s-1"), "get", context.timeoutMs);
    expectThat(got?.reason === "clearer", `a second put left the reason ${describe(got?.reason)}, not clearer`);
    expectThat(got.alternatives.length === 0 && got.skill === undefined, `a second put without alternatives and skill kept ${describe({ alternatives: got.alternatives, skill: got.skill })}`);
    expectThat(got.kind === undefined, `a second put without a kind kept ${describe(got.kind)}`);
    expectThat((await succeeds(store.list(documentId), "list", context.timeoutMs)).length === 1, "a second put of the same id made a second record");
  },
};

const perDocument: DetailsRule = {
  id: "per-document",
  title: "the same suggestion id in two documents is two records",
  async check(subject, context) {
    const store = await subject.open("editor");
    const first = context.documentId();
    const second = context.documentId();
    await succeeds(store.put(first, "s-1", { reason: "in first" }), "put", context.timeoutMs);
    expectThat((await succeeds(store.get(second, "s-1"), "get", context.timeoutMs)) === null, "details put in one document were returned for another");
    await succeeds(store.put(second, "s-1", { reason: "in second" }), "put", context.timeoutMs);
    const got = await succeeds(store.get(first, "s-1"), "get", context.timeoutMs);
    expectThat(got?.reason === "in first", "a put in one document replaced the details in another");
  },
};

async function expectRefusedAndNotStored(store: SuggestionDetailsStore, documentId: string, details: SuggestionDetailsInput, kind: "too-large" | "invalid", what: string, context: RuleContext) {
  await expectBackendError(store.put(documentId, "s-over", details), kind, what, context.timeoutMs);
  expectThat((await succeeds(store.get(documentId, "s-over"), "get", context.timeoutMs)) === null, `${what} was refused, but it was stored anyway`);
}

const capsStrings: DetailsRule = {
  id: "caps",
  title: "a kind, reason, skill, alternative or list over its cap is refused with too-large and not stored; values at the caps are stored",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    const { maxKindChars, maxReasonChars, maxAlternatives, maxAlternativeChars, maxSkillChars } = suggestionDetailsLimits;
    await expectRefusedAndNotStored(store, documentId, { kind: "x".repeat(maxKindChars + 1) }, "too-large", "put with a kind one over the cap", context);
    await expectRefusedAndNotStored(store, documentId, { reason: "x".repeat(maxReasonChars + 1) }, "too-large", "put with a reason one over the cap", context);
    await expectRefusedAndNotStored(store, documentId, { skill: "x".repeat(maxSkillChars + 1) }, "too-large", "put with a skill one over the cap", context);
    await expectRefusedAndNotStored(store, documentId, { alternatives: Array.from({ length: maxAlternatives + 1 }, () => "x") }, "too-large", "put with one alternative too many", context);
    await expectRefusedAndNotStored(store, documentId, { alternatives: ["x".repeat(maxAlternativeChars + 1)] }, "too-large", "put with an alternative one over the cap", context);

    const atCaps: SuggestionDetailsInput = {
      kind: "k".repeat(maxKindChars),
      reason: "r".repeat(maxReasonChars),
      skill: "s".repeat(maxSkillChars),
      alternatives: Array.from({ length: maxAlternatives }, () => "a".repeat(maxAlternativeChars)),
    };
    await succeeds(store.put(documentId, "s-cap", atCaps), "put at the caps", context.timeoutMs);
    const got = await succeeds(store.get(documentId, "s-cap"), "get", context.timeoutMs);
    expectThat(
      got?.kind?.length === maxKindChars && got.reason?.length === maxReasonChars && got.skill?.length === maxSkillChars && got.alternatives.length === maxAlternatives && got.alternatives.every((alternative) => alternative.length === maxAlternativeChars),
      "details exactly at their caps were not stored whole",
    );
  },
};

const checksKinds: DetailsRule = {
  id: "kinds-checked",
  title: "a kind that is blank, or isn't one line without control characters, is refused with invalid and not stored; any other text is stored as given",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    for (const kind of ["", " ", "two\nlines", "a\ttab", "line\u2028separator"]) {
      await expectRefusedAndNotStored(store, documentId, { kind }, "invalid", `put with the kind ${JSON.stringify(kind)}`, context);
    }
    // Plain text, whatever it looks like: it is the reader that never treats it as HTML.
    for (const kind of ["<b>Größe</b>", "constructor"]) {
      await succeeds(store.put(documentId, "s-kind", { kind }), `put with the kind ${JSON.stringify(kind)}`, context.timeoutMs);
      const got = await succeeds(store.get(documentId, "s-kind"), "get", context.timeoutMs);
      expectThat(got?.kind === kind, `the kind ${JSON.stringify(kind)} came back as ${describe(got?.kind)}`);
    }
  },
};

const checksIds: DetailsRule = {
  id: "ids-checked",
  title: "a suggestion id a mark can't carry is refused with invalid, and nothing is stored",
  async check(subject, context) {
    const store = await subject.open("editor");
    const documentId = context.documentId();
    for (const id of ["", "has space", "a".repeat(65), "bad/id", "__proto__ "]) {
      await expectBackendError(store.put(documentId, id, { reason: "x" }), "invalid", `put with the suggestion id ${JSON.stringify(id)}`, context.timeoutMs);
    }
    expectThat((await succeeds(store.list(documentId), "list", context.timeoutMs)).length === 0, "a put with an invalid suggestion id was refused, but stored anyway");
    await succeeds(store.put(documentId, "a".repeat(64), { reason: "x" }), "put with a 64-character id", context.timeoutMs);
  },
};

/** Details written by the editor, which a client without the right to write then tries to change. */
async function sharedDetails(subject: SuggestionDetailsStoreSubject, context: RuleContext) {
  const editor = await subject.open("editor");
  const documentId = context.documentId();
  await succeeds(editor.put(documentId, "s-1", { reason: "original" }), "put", context.timeoutMs);
  return { documentId, editor };
}

async function expectUnchanged(editor: SuggestionDetailsStore, documentId: string, what: string, context: RuleContext) {
  const listed = await succeeds(editor.list(documentId), "list", context.timeoutMs);
  expectThat(listed.length === 1 && listed[0]!.reason === "original", `${what}, but the details changed anyway`);
}

const readOnly: DetailsRule = {
  id: "read-only",
  title: "a reader can get and list details, but put is refused with forbidden and changes nothing",
  appliesTo: (subject) => canOpen(subject, "reader"),
  async check(subject, context) {
    const { documentId, editor } = await sharedDetails(subject, context);
    const reader = await subject.open("reader");
    expectThat((await succeeds(reader.get(documentId, "s-1"), "a reader's get", context.timeoutMs))?.reason === "original", "a reader can't get details");
    expectThat((await succeeds(reader.list(documentId), "a reader's list", context.timeoutMs)).length === 1, "a reader can't list details");
    await expectBackendError(reader.put(documentId, "s-1", { reason: "changed" }), "forbidden", "a reader's put", context.timeoutMs);
    await expectBackendError(reader.put(documentId, "s-2", { reason: "new" }), "forbidden", "a reader's put of a new id", context.timeoutMs);
    await expectUnchanged(editor, documentId, "a reader's put was refused with forbidden", context);
  },
};

const noAccess: DetailsRule = {
  id: "no-access",
  title: "a signed-in client without access can't read or write a document's details: list and put are refused with forbidden (or not-found), get is refused or returns null, and nothing changes",
  appliesTo: (subject) => canOpen(subject, "outsider"),
  async check(subject, context) {
    const { documentId, editor } = await sharedDetails(subject, context);
    const store = await subject.open("outsider");
    const refused = ["forbidden", "not-found"] as const;
    await expectBackendError(store.list(documentId), refused, "list by a signed-in client without access", context.timeoutMs);
    await expectHiddenOrRefused(store.get(documentId, "s-1"), refused, "get by a signed-in client without access", context.timeoutMs);
    await expectBackendError(store.put(documentId, "s-1", { reason: "changed" }), refused, "put by a signed-in client without access", context.timeoutMs);
    await expectUnchanged(editor, documentId, "a put by a client without access was refused", context);
  },
};

const signedOut: DetailsRule = {
  id: "signed-out",
  title: "a client with no or invalid credentials gets unauthorized from every call, and changes nothing",
  appliesTo: (subject) => canOpen(subject, "signed-out"),
  async check(subject, context) {
    const { documentId, editor } = await sharedDetails(subject, context);
    const store = await subject.open("signed-out");
    const what = "with no or invalid credentials";
    await expectBackendError(store.list(documentId), "unauthorized", `list ${what}`, context.timeoutMs);
    await expectBackendError(store.get(documentId, "s-1"), "unauthorized", `get ${what}`, context.timeoutMs);
    await expectBackendError(store.put(documentId, "s-1", { reason: "changed" }), "unauthorized", `put ${what}`, context.timeoutMs);
    await expectUnchanged(editor, documentId, `a put ${what} was refused`, context);
  },
};

/** Every SuggestionDetailsStore rule, in the order the docs list them. */
export const suggestionDetailsStoreRules: readonly DetailsRule[] = [
  storesDetails,
  missingDetails,
  replacesDetails,
  perDocument,
  capsStrings,
  checksKinds,
  checksIds,
  readOnly,
  noAccess,
  signedOut,
];
