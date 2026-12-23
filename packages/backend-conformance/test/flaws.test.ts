// The kit has teeth: for each rule, a backend that breaks only that rule fails it.
import { describe, expect, it } from "vitest";
import { ruleContext } from "../src/describe.ts";
import { assetStoreRules } from "../src/asset-store-rules.ts";
import { commentStoreRules } from "../src/comment-store-rules.ts";
import { documentStoreRules } from "../src/document-store-rules.ts";
import { presenceChannelRules } from "../src/presence-channel-rules.ts";
import type { Rule } from "../src/subject.ts";
import { suggestionDetailsStoreRules } from "../src/suggestion-details-rules.ts";
import { ConformanceFailure } from "../src/support.ts";
import { updateChannelRules } from "../src/update-channel-rules.ts";
import type { Flaw } from "./flawed-memory-backend.ts";
import { memorySubjects } from "./subjects.ts";

type Contract = "updates" | "presence" | "documents" | "comments" | "suggestions" | "assets";

/** Each flaw, the rule that must catch it, and a phrase from that rule's failure message for exactly this break. */
const caughtBy: readonly [Flaw, Contract, string, string | RegExp][] = [
  ["ack-before-store", "updates", "saved", "was acknowledged, but a loadSince(null) right after it doesn't return it"],
  ["lost-on-restart", "updates", "survives-restart", "after a crash and restart, acknowledged updates are missing"],
  ["duplicate-refused", "updates", "duplicates-and-order", "rejected with BackendError: duplicate update"],
  ["cursor-skips", "updates", "cursor-never-skips", "following cursors from loadSince lost updates"],
  ["cursor-in-subscribe", "updates", "no-live-cursor", "subscribe passed a cursor with live updates"],
  ["cursor-without-incarnation", "updates", "cursors-checked", "loadSince with a cursor from another document"],
  ["incarnation-ignored", "updates", "cursors-checked", "loadSince with a cursor from another document, whose position this document has reached"],
  ["restored-cursor-accepted", "updates", "cursors-checked", "loadSince with a cursor from before a restore, once the restored document has reached its position again"],
  ["beyond-accepted", "updates", "cursors-checked", "loadSince with a cursor beyond the backend's current position"],
  ["cursor-backwards", "updates", "cursor-forward", "its cursor moved backwards"],
  ["cursor-skips-rarely", "updates", "cursor-never-skips", "following cursors from loadSince lost updates"],
  ["send-not-atomic", "updates", "converges", "not the merged document"],
  ["compaction-overwrites-concurrent", "updates", "compaction-during-load", "updates acknowledged while a compaction ran were lost"],
  ["offline-after-too-large", "updates", "too-big-is-too-large", "it must report too-large, never offline"],
  ["restore-keeps-incarnation", "updates", "restore-recovery", "wasn't refused as invalid, so the editor never re-sent"],
  ["compaction-drops-later", "updates", "compaction-keeps-later-updates", "an update stored after the compaction's cursor was lost"],
  ["compaction-not-atomic", "updates", "compaction-during-load", "a client that loaded during a compaction ended with"],
  ["compact-unchecked", "updates", "compaction-checked", "a reader's compact should reject"],
  ["never-online", "updates", "status", "the channel should come online"],
  ["close-hangs", "updates", "closed", "send after close did not settle"],
  ["plain-errors", "updates", "closed", "send after close should reject with a BackendError"],
  ["read-only-hidden", "updates", "read-only", "a reader's channel should report isReadOnly"],
  ["no-access-as-unauthorized", "updates", "no-access", "should reject with \"forbidden\" or \"not-found\", but rejected with \"unauthorized\""],
  ["signed-out-as-forbidden", "updates", "signed-out", "should reject with \"unauthorized\", but rejected with \"forbidden\""],
  ["oversize-accepted", "updates", "stated-limit", "an update over the stated limit should reject"],
  ["limit-unstated", "updates", "stated-limit", "states no limits.maxUpdateBytes"],
  ["limit-counts-total", "updates", "stated-limit", "rejected with BackendError: document over the size limit"],
  ["too-big-as-offline", "updates", "too-big-is-too-large", "was refused with offline, not too-large"],
  ["echoes-self", "presence", "sees-others", "was listed among its own peers"],
  // Arriving out of order, the latest state either never lands last, or lands and is then replaced.
  ["publishes-out-of-order", "presence", "latest-wins", /bob should end with alice's latest state|an older state replaced alice's latest one/],
  ["actor-from-state", "presence", "identity", "a peer's actor was taken from the state it published"],
  ["name-from-state", "presence", "identity", "displayName was taken from the state it published"],
  ["display-name-missing", "presence", "identity", "from the backend's own record"],
  ["size-in-characters", "presence", "size-capped", "over the cap in UTF-8 bytes (but not in characters)"],
  ["cap-too-low", "presence", "size-capped", "rejected with BackendError: presence state over the cap"],
  ["reader-presence-refused", "presence", "readers-publish", "rejected with BackendError: read access only"],
  ["leave-ignored", "presence", "leaves", "publish(null) should remove alice"],
  ["never-stale", "presence", "stale-dropped", "a dropped peer should be gone once it is stale"],
  ["no-republish", "presence", "republishes", "was dropped after"],
  ["oversize-relayed", "presence", "size-capped", "one byte over the cap should reject"],
  ["oversize-silently-dropped", "presence", "size-capped", "one byte over the cap should reject"],
  ["missing-as-empty", "documents", "missing", "load of a missing document returned"],
  ["create-overwrites", "documents", "create-once", "a second create of the same document"],
  ["ignores-version", "documents", "versions", "a save on an older version"],
  ["save-not-atomic", "documents", "atomic-save", "saves on the same version succeeded"],
  ["document-lost-on-restart", "documents", "survives-restart", "a saved document was lost or changed by a restart"],
  ["load-hides-read-only", "documents", "read-only", "a reader's load doesn't say isReadOnly"],
  ["create-reuses-id", "documents", "creates-drafts", "two creates returned the same documentId"],
  ["create-not-stored", "documents", "creates-drafts", "a created document can't be loaded"],
  ["no-access-as-unauthorized", "documents", "no-access", "should reject with \"forbidden\" or \"not-found\", or return null, but rejected with \"unauthorized\""],
  ["signed-out-as-forbidden", "documents", "signed-out", "should reject with \"unauthorized\", but rejected with \"forbidden\""],
  ["access-checked-on-create-only", "documents", "no-access", "load by a signed-in client without access should reject with \"forbidden\" or \"not-found\", or return null, but returned the document"],
  ["access-checked-on-create-only", "documents", "signed-out", "load with no or invalid credentials should reject with \"unauthorized\", but resolved"],
  ["reader-save-stored", "documents", "read-only", "a reader's save was refused with forbidden, but the document changed anyway"],
  ["save-creates-missing", "documents", "save-needs-document", "a save on a version of a missing document"],
  ["thread-ids-repeat", "comments", "creates-thread", "two creates returned the same thread id"],
  ["thread-anchor-trimmed", "comments", "creates-thread", "create returned the anchor"],
  ["thread-list-mixes-documents", "comments", "reads-threads", "list returned 2 thread(s) for a document with one"],
  ["thread-missing-is-error", "comments", "missing-thread", "of a missing thread should succeed here, but rejected with BackendError: no such thread"],
  ["thread-ids-in-plain-object", "comments", "missing-thread", 'get("constructor") of a missing thread returned'],
  ["reply-to-missing-creates", "comments", "missing-thread-mutations", "reply to the missing thread \"no-such-thread\" should reject with \"not-found\", but resolved"],
  ["resolve-missing-ignored", "comments", "missing-thread-mutations", "resolve of the missing thread \"no-such-thread\" should reject with \"not-found\", but resolved"],
  ["thread-replies-newest-first", "comments", "replies-and-resolves", "(oldest first)"],
  ["thread-delete-ignored", "comments", "deletes-and-restores", "get still returns a deleted thread"],
  ["thread-restored-reopened", "comments", "deletes-and-restores", "not as it was"],
  ["thread-delete-twice-is-error", "comments", "deletes-and-restores", "a second delete should succeed here"],
  ["thread-reader-delete-ignored", "comments", "read-only", "a reader's delete should reject with \"forbidden\", but resolved"],
  ["thread-body-cap-ignored", "comments", "caps", "create with a body one over the cap should reject with \"too-large\", but resolved"],
  ["thread-quote-cap-ignored", "comments", "caps", "create with a quote one over the cap should reject with \"too-large\", but resolved"],
  ["thread-block-id-cap-ignored", "comments", "caps", "create with a block id one over the cap should reject with \"too-large\", but resolved"],
  ["thread-empty-body-accepted", "comments", "caps", "create with an empty body should reject with \"invalid\", but resolved"],
  ["thread-stored-before-checks", "comments", "caps", "was refused, but it was stored anyway"],
  ["thread-reader-may-write", "comments", "read-only", "a reader's create should reject with \"forbidden\", but resolved"],
  ["no-access-as-unauthorized", "comments", "no-access", "should reject with \"forbidden\" or \"not-found\", but rejected with \"unauthorized\""],
  ["signed-out-as-forbidden", "comments", "signed-out", "should reject with \"unauthorized\", but rejected with \"forbidden\""],
  ["details-ids-in-plain-object", "suggestions", "missing-details", 'get("constructor") without details returned'],
  ["details-skill-dropped", "suggestions", "stores-details", "returned {"],
  ["details-kind-dropped", "suggestions", "stores-details", "put returned the kind undefined, not the one given"],
  ["details-missing-is-error", "suggestions", "missing-details", "without details should succeed here, but rejected with BackendError: no details for this suggestion"],
  ["details-put-merges", "suggestions", "put-replaces", "a second put without alternatives and skill kept"],
  ["details-shared-across-documents", "suggestions", "per-document", "details put in one document were returned for another"],
  ["details-kind-cap-ignored", "suggestions", "caps", "put with a kind one over the cap should reject with \"too-large\", but rejected with \"invalid\""],
  ["details-kind-unchecked", "suggestions", "kinds-checked", 'put with the kind "" should reject with "invalid", but resolved'],
  ["details-reason-cap-ignored", "suggestions", "caps", "put with a reason one over the cap should reject with \"too-large\", but resolved"],
  ["details-skill-cap-ignored", "suggestions", "caps", "put with a skill one over the cap should reject with \"too-large\", but resolved"],
  ["details-alternatives-count-ignored", "suggestions", "caps", "put with one alternative too many should reject with \"too-large\", but resolved"],
  ["details-alternative-cap-ignored", "suggestions", "caps", "put with an alternative one over the cap should reject with \"too-large\", but resolved"],
  ["details-stored-before-checks", "suggestions", "caps", "was refused, but it was stored anyway"],
  ["details-bad-id-accepted", "suggestions", "ids-checked", "should reject with \"invalid\", but resolved"],
  ["details-reader-may-write", "suggestions", "read-only", "a reader's put should reject with \"forbidden\", but resolved"],
  ["no-access-as-unauthorized", "suggestions", "no-access", "should reject with \"forbidden\" or \"not-found\", but rejected with \"unauthorized\""],
  ["signed-out-as-forbidden", "suggestions", "signed-out", "should reject with \"unauthorized\", but rejected with \"forbidden\""],
  ["asset-not-stored", "assets", "stores-upload", "an uploaded file can't be read back"],
  ["asset-same-bytes-one-address", "assets", "removes-upload", "another upload of the same bytes can't be read back"],
  ["asset-remove-ignored", "assets", "removes-upload", "a removed file can still be read"],
  ["asset-remove-unchecked", "assets", "remove-checked", "remove of another document's file should reject"],
  ["asset-reader-may-write", "assets", "read-only", "a reader's upload should reject with \"forbidden\", but resolved"],
  ["no-access-as-unauthorized", "assets", "no-access", "should reject with \"forbidden\" or \"not-found\", but rejected with \"unauthorized\""],
  ["signed-out-as-forbidden", "assets", "signed-out", "should reject with \"unauthorized\", but rejected with \"forbidden\""],
];

const rules: Record<Contract, readonly Rule<never>[]> = {
  updates: updateChannelRules as readonly Rule<never>[],
  presence: presenceChannelRules as readonly Rule<never>[],
  documents: documentStoreRules as readonly Rule<never>[],
  comments: commentStoreRules as readonly Rule<never>[],
  suggestions: suggestionDetailsStoreRules as readonly Rule<never>[],
  assets: assetStoreRules as readonly Rule<never>[],
};

describe("the conformance kit catches a backend that breaks one rule", () => {
  for (const [flaw, contract, ruleId, phrase] of caughtBy) {
    it(`${contract} rule ${ruleId} fails a backend with the flaw "${flaw}"`, async () => {
      const rule = rules[contract].find((candidate) => candidate.id === ruleId)!;
      const subject = memorySubjects(flaw)[contract] as never;
      const outcome = await rule.check(subject, ruleContext(ruleId, { timeoutMs: 500 })).then(
        () => null,
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(ConformanceFailure);
      // The failure must come from the check meant for this break, not from another assertion of the rule.
      expect((outcome as Error).message).toMatch(phrase);
    });
  }

  it("has a flawed backend for every rule", () => {
    const covered = new Set(caughtBy.map(([, contract, ruleId]) => `${contract}:${ruleId}`));
    const every = (Object.keys(rules) as Contract[]).flatMap((contract) => rules[contract].map((rule) => `${contract}:${rule.id}`));
    expect(every.filter((rule) => !covered.has(rule))).toEqual([]);
  });
});
