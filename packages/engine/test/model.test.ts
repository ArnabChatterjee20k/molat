import { describe, expect, it } from "vitest";
import { isTextRun } from "../src/index.ts";

describe("isTextRun", () => {
  it("tells text runs from inline atoms", () => {
    expect(isTextRun({ text: "hi" })).toBe(true);
    expect(isTextRun({ type: "mention", attrs: { id: "u1" } })).toBe(false);
  });
});
