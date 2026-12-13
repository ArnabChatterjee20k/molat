import { describe, expect, it } from "vitest";
import { TokenBucket } from "../src/limits.ts";

describe("TokenBucket", () => {
  it("allows a burst, then refills at its rate without going over the burst", () => {
    let now = 0;
    const bucket = new TokenBucket({ perSecond: 10, burst: 3 }, () => now);
    expect([bucket.take(1), bucket.take(1), bucket.take(1), bucket.take(1)]).toEqual([true, true, true, false]);
    now = 100;
    expect(bucket.take(1)).toBe(true);
    expect(bucket.take(1)).toBe(false);
    now = 60_000;
    expect([bucket.take(3), bucket.take(1)]).toEqual([true, false]);
  });

  it("takes a cost larger than one token at once, and refuses a cost above the burst", () => {
    let now = 0;
    const bucket = new TokenBucket({ perSecond: 1000, burst: 4096 }, () => now);
    expect(bucket.take(4000)).toBe(true);
    expect(bucket.take(200)).toBe(false);
    now = 200;
    expect(bucket.take(200)).toBe(true);
    expect(bucket.take(5000)).toBe(false);
  });

  it("reports full only once it has refilled to its burst", () => {
    let now = 0;
    const bucket = new TokenBucket({ perSecond: 1, burst: 2 }, () => now);
    expect(bucket.isFull()).toBe(true);
    bucket.take(1);
    expect(bucket.isFull()).toBe(false);
    now = 999;
    expect(bucket.isFull()).toBe(false);
    now = 1000;
    expect(bucket.isFull()).toBe(true);
  });

  it("ignores a clock that goes backwards", () => {
    let now = 1000;
    const bucket = new TokenBucket({ perSecond: 1, burst: 1 }, () => now);
    expect(bucket.take(1)).toBe(true);
    now = 0;
    expect(bucket.take(1)).toBe(false);
  });
});
