import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { isOrderKey, keyBetween, keysBetween } from "../src/order-key.ts";

/** Keys the module can produce: built by random inserts into a list. */
const keyList = fc.array(fc.nat(), { maxLength: 200 }).map((picks) => {
  const keys: string[] = [];
  for (const pick of picks) {
    const index = keys.length === 0 ? 0 : pick % (keys.length + 1);
    keys.splice(index, 0, keyBetween(keys[index - 1] ?? null, keys[index] ?? null));
  }
  return keys;
});

describe("order keys", () => {
  it("every key sorts strictly between its neighbours and stays a valid key", () => {
    fc.assert(
      fc.property(keyList, (keys) => {
        for (let i = 1; i < keys.length; i++) expect(keys[i - 1]! < keys[i]!).toBe(true);
        for (const key of keys) expect(isOrderKey(key)).toBe(true);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("keysBetween returns increasing keys inside the bounds", () => {
    const keys = keysBetween("a5", "a6", 50);
    expect(keys).toHaveLength(50);
    expect(["a5", ...keys, "a6"].every((key, i, all) => i === 0 || all[i - 1]! < key)).toBe(true);
  });

  it("appending or prepending many keys keeps them short", () => {
    let last: string | null = null;
    let first: string | null = null;
    for (let i = 0; i < 100_000; i++) {
      last = keyBetween(last, null);
      first = keyBetween(null, first);
    }
    expect(last!.length).toBeLessThanOrEqual(4);
    expect(first!.length).toBeLessThanOrEqual(4);
    expect(first! < last!).toBe(true);
  });

  it("repeated inserts at one spot grow keys slowly", () => {
    let low = keyBetween(null, null);
    const high = keyBetween(low, null);
    for (let i = 0; i < 1000; i++) low = keyBetween(low, high);
    // About one character per five inserts: the known worst case of midpoint keys (LAYOUT.md).
    expect(low.length).toBeLessThan(250);
  });

  it("rejects bounds in the wrong order", () => {
    expect(() => keyBetween("b", "a")).toThrow();
    expect(() => keyBetween("a0", "a0")).toThrow();
    expect(() => keyBetween("a0", "not a key")).toThrow();
  });
});
