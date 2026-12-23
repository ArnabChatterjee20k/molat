import { describe, expect, it } from "vitest";
import { distanceInto } from "../src/caret-in-sight.ts";

const seen = { from: 100, to: 500 };

describe("how far to scroll to a caret", () => {
  it("is nothing for a caret in sight, up to the very edge", () => {
    for (const from of [100, 300, 480]) expect(distanceInto({ from, to: from + 20 }, seen)).toBe(0);
  });

  it("brings a caret that just left back with a small margin", () => {
    expect(distanceInto({ from: 490, to: 510 }, seen)).toBe(34);
    expect(distanceInto({ from: 90, to: 110 }, seen)).toBe(-34);
  });

  it("brings a caret that was far away to the middle", () => {
    expect(distanceInto({ from: 2000, to: 2020 }, seen)).toBe(1710);
    expect(distanceInto({ from: -2000, to: -1980 }, seen)).toBe(-2290);
  });

  it("leaves a block that is larger than the box where it is while some of it shows, else goes to its start", () => {
    expect(distanceInto({ from: 50, to: 900 }, seen)).toBe(0);
    expect(distanceInto({ from: 700, to: 1500 }, seen)).toBe(600);
  });

  it("is nothing for a box without room, and keeps the margin within a small one", () => {
    expect(distanceInto({ from: 200, to: 220 }, { from: 100, to: 100 })).toBe(0);
    expect(distanceInto({ from: 122, to: 142 }, { from: 100, to: 130 })).toBe(17);
  });
});
