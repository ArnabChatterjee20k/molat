import { describe, expect, it, vi } from "vitest";

const loads = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/index.ts", () => {
  loads.count++;
  if (loads.count === 1) throw new Error("chunk failed to load");
  return { MolatEditor: class {} };
});

describe("defineElements", () => {
  it("tries again after a failed load, then keeps the loaded elements", async () => {
    const { defineElements } = await import("../src/define.ts");
    await expect(defineElements()).rejects.toThrow();
    const elements = await defineElements();
    expect(elements.MolatEditor).toBeTypeOf("function");
    expect(await defineElements()).toBe(elements);
    expect(loads.count).toBe(2);
  });
});
