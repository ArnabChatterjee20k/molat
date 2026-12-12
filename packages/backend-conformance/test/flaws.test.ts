// The kit has teeth: for each rule, a backend that breaks only that rule fails it.
import { describe, expect, it } from "vitest";
import { ruleContext } from "../src/describe.ts";
import { documentStoreRules } from "../src/document-store-rules.ts";
import type { Flaw } from "../src/memory-backend.ts";
import { presenceChannelRules } from "../src/presence-channel-rules.ts";
import type { Rule } from "../src/subject.ts";
import { ConformanceFailure } from "../src/support.ts";
import { updateChannelRules } from "../src/update-channel-rules.ts";
import { memorySubjects } from "./subjects.ts";

type Contract = "updates" | "presence" | "documents";

const caughtBy: readonly [Flaw, Contract, string][] = [
  ["ack-before-store", "updates", "saved"],
  ["lost-on-restart", "updates", "survives-restart"],
  ["duplicate-refused", "updates", "duplicates-and-order"],
  ["cursor-skips", "updates", "cursor-never-skips"],
  ["cursor-in-subscribe", "updates", "no-live-cursor"],
  ["cursor-without-incarnation", "updates", "cursors-checked"],
  ["restore-keeps-incarnation", "updates", "restore-recovery"],
  ["compaction-drops-later", "updates", "compaction-keeps-later-updates"],
  ["compaction-not-atomic", "updates", "compaction-during-load"],
  ["compact-unchecked", "updates", "compaction-checked"],
  ["never-online", "updates", "status"],
  ["close-hangs", "updates", "closed"],
  ["plain-errors", "updates", "closed"],
  ["read-only-hidden", "updates", "read-only"],
  ["unauthorized-as-forbidden", "updates", "unauthorized"],
  ["oversize-accepted", "updates", "stated-limit"],
  ["limit-unstated", "updates", "stated-limit"],
  ["limit-counts-total", "updates", "stated-limit"],
  ["too-big-as-offline", "updates", "too-big-is-too-large"],
  ["echoes-self", "presence", "sees-others"],
  ["publishes-out-of-order", "presence", "latest-wins"],
  ["actor-from-state", "presence", "identity"],
  ["name-from-state", "presence", "identity"],
  ["leave-ignored", "presence", "leaves"],
  ["never-stale", "presence", "stale-dropped"],
  ["no-republish", "presence", "republishes"],
  ["oversize-relayed", "presence", "size-capped"],
  ["oversize-silently-dropped", "presence", "size-capped"],
  ["missing-as-empty", "documents", "missing"],
  ["create-overwrites", "documents", "create-once"],
  ["ignores-version", "documents", "versions"],
  ["save-not-atomic", "documents", "atomic-save"],
  ["document-lost-on-restart", "documents", "survives-restart"],
  ["load-hides-read-only", "documents", "read-only"],
  ["create-reuses-id", "documents", "creates-drafts"],
  ["create-not-stored", "documents", "creates-drafts"],
  ["unauthorized-as-forbidden", "documents", "unauthorized"],
];

const rules: Record<Contract, readonly Rule<never>[]> = {
  updates: updateChannelRules as readonly Rule<never>[],
  presence: presenceChannelRules as readonly Rule<never>[],
  documents: documentStoreRules as readonly Rule<never>[],
};

describe("the conformance kit catches a backend that breaks one rule", () => {
  for (const [flaw, contract, ruleId] of caughtBy) {
    it(`${contract} rule ${ruleId} fails a backend with the flaw "${flaw}"`, async () => {
      const rule = rules[contract].find((candidate) => candidate.id === ruleId)!;
      const subject = memorySubjects(flaw)[contract] as never;
      const outcome = await rule.check(subject, ruleContext(ruleId, { timeoutMs: 500 })).then(
        () => null,
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(ConformanceFailure);
    });
  }

  it("has a flawed backend for every rule", () => {
    const covered = new Set(caughtBy.map(([, contract, ruleId]) => `${contract}:${ruleId}`));
    const every = (Object.keys(rules) as Contract[]).flatMap((contract) => rules[contract].map((rule) => `${contract}:${rule.id}`));
    expect(every.filter((rule) => !covered.has(rule) && rule !== "updates:converges")).toEqual([]);
  });
});
