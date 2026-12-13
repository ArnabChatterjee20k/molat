// @vitest-environment node
import { describe, expect, test } from "vitest";

describe("<molat-sync-status> on the server", () => {
  test("loads without a DOM and registers nothing", async () => {
    expect(typeof HTMLElement).toBe("undefined");
    const { MolatSyncStatus } = await import("../src/sync-status.ts");
    expect(typeof MolatSyncStatus).toBe("function");
  });
});
