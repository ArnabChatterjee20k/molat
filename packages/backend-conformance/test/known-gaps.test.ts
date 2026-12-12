// A known gap excuses only the failure it names: a pass or a different failure is reported.
import { describe, expect, it } from "vitest";
import { checkRule } from "../src/describe.ts";
import { updateChannelRules } from "../src/update-channel-rules.ts";
import { memorySubjects } from "./subjects.ts";

const cursorsChecked = updateChannelRules.find((rule) => rule.id === "cursors-checked")!;
const options = { timeoutMs: 500 };

function outcomeOf(check: Promise<void>): Promise<unknown> {
  return check.then(
    () => "passed",
    (error: unknown) => error,
  );
}

describe("knownGaps", () => {
  it("accepts the failure a gap names", async () => {
    const subject = memorySubjects("beyond-accepted").updates;
    const gap = { reason: "#123", failsWith: /beyond the backend's current position/ };
    expect(await outcomeOf(checkRule(cursorsChecked, subject, options, gap))).toBe("passed");
  });

  it("reports a rule that fails another way than its gap names", async () => {
    const subject = memorySubjects("cursor-without-incarnation").updates;
    const gap = { reason: "#123", failsWith: /beyond the backend's current position/ };
    const outcome = await outcomeOf(checkRule(cursorsChecked, subject, options, gap));
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/has a known gap \("#123"\) but failed another way: loadSince with a cursor from another document/);
  });

  it("matches failsWith against the rule's own message, the same way each time, whatever the pattern's flags", async () => {
    const subject = memorySubjects("beyond-accepted").updates;
    const gap = { reason: "#123", failsWith: /current position should reject with "invalid", but resolved$/g };
    for (let run = 0; run < 3; run++) expect(await outcomeOf(checkRule(cursorsChecked, subject, options, gap))).toBe("passed");
  });

  it("accepts any failure for a gap given only as a reason", async () => {
    const subject = memorySubjects("cursor-without-incarnation").updates;
    expect(await outcomeOf(checkRule(cursorsChecked, subject, options, "#123"))).toBe("passed");
  });

  it("reports a gap the backend no longer has", async () => {
    const subject = memorySubjects().updates;
    const outcome = await outcomeOf(checkRule(cursorsChecked, subject, options, "#123"));
    expect((outcome as Error).message).toMatch(/now passes, so its known gap \("#123"\) can be removed/);
  });
});
