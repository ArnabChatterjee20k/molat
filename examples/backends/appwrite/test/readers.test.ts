// The readers of rows any editor can write straight through Appwrite's API, on the worst input we could think of:
// each finishes within the time budget and answers "not this" (undefined, which the adapters report as `invalid`).
import { describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../../test-support/time-budget.ts";
import { fromBase64 } from "../src/base64.ts";
import { parseJson } from "../src/json.ts";

function timed(read: () => unknown): { value: unknown; ms: number } {
  read(); // warm-up
  const start = performance.now();
  const value = read();
  return { value, ms: performance.now() - start };
}

describe("readers of untrusted rows", () => {
  it.each([
    ["1 MiB of openers with no closers", "[".repeat(1024 * 1024)],
    ["1 MiB of alternating object and array openers", '{"a":['.repeat(1024 * 1024 / 6)],
    ["1 MiB of escaped backslashes in an unclosed string", `{"blocks":["${"\\\\".repeat(512 * 1024)}`],
    ["1 MiB of escaped quotes in an unclosed string", `"${'\\"'.repeat(512 * 1024)}`],
    ["1 MiB of unmatched closers", "]}".repeat(512 * 1024)],
  ])("parseJson refuses %s within the time budget", (_name, text) => {
    const { value, ms } = timed(() => parseJson(text));
    expect(value).toBeUndefined();
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it.each([
    ["700 000 characters that aren't base64", "!".repeat(700_000)],
    ["700 000 base64 characters with a bad one at the end", `${"A".repeat(699_999)}!`],
    ["700 001 base64 characters (a bad length)", "A".repeat(700_001)],
  ])("fromBase64 refuses %s within the time budget", (_name, text) => {
    const { value, ms } = timed(() => fromBase64(text));
    expect(value).toBeUndefined();
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("decodes 700 000 base64 characters within the time budget", () => {
    const { value, ms } = timed(() => fromBase64("A".repeat(700_000)));
    expect((value as Uint8Array).length).toBe(525_000);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
