import { describe, expect, it } from "vitest";
import { defaultLimits } from "../src/limits.ts";

// limits.ts is shared with the document and connection limits (#19). A merge that kept an older
// copy of the file would quietly change these defaults, so pin them here.
describe("shared limits", () => {
  it("keep the document and sync defaults", () => {
    expect(defaultLimits.maxDocumentBytes).toBe(8 * 1024 * 1024);
    expect(defaultLimits.syncRequestRate).toEqual({ perSecond: 0.1, burst: 4 });
  });
});
