// A rule whose optional part the backend lacks is reported as skipped, never as passed.
import type { DocumentStore, UpdateChannel } from "@molat/backend";
import { describe, expect, it } from "vitest";
import { ruleContext } from "../src/describe.ts";
import { documentStoreRules } from "../src/document-store-rules.ts";
import type { DocumentStoreSubject, UpdateChannelSubject } from "../src/subject.ts";
import { RuleSkipped } from "../src/support.ts";
import { updateChannelRules } from "../src/update-channel-rules.ts";
import { memorySubjects } from "./subjects.ts";

function outcomeOf(check: Promise<void>): Promise<unknown> {
  return check.then(
    () => "passed",
    (error: unknown) => error,
  );
}

describe("optional parts", () => {
  it("skips the compaction rules for a channel without compact", async () => {
    const reference = memorySubjects().updates;
    const subject: UpdateChannelSubject = {
      ...reference,
      async open(documentId, role) {
        const channel: UpdateChannel = await reference.open(documentId, role);
        return Object.assign(Object.create(channel) as UpdateChannel, { compact: undefined });
      },
    };
    for (const id of ["compaction-keeps-later-updates", "compaction-during-load", "compaction-checked"]) {
      const rule = updateChannelRules.find((candidate) => candidate.id === id)!;
      expect(await outcomeOf(rule.check(subject, ruleContext(id, { timeoutMs: 500 }))), id).toBeInstanceOf(RuleSkipped);
    }
  });

  it("skips creates-drafts for a store without create", async () => {
    const reference = memorySubjects().documents;
    const subject: DocumentStoreSubject = {
      ...reference,
      async open(role) {
        const { load, save }: DocumentStore = await reference.open(role);
        return { load, save };
      },
    };
    const rule = documentStoreRules.find((candidate) => candidate.id === "creates-drafts")!;
    expect(await outcomeOf(rule.check(subject, ruleContext(rule.id, { timeoutMs: 500 })))).toBeInstanceOf(RuleSkipped);
  });
});
