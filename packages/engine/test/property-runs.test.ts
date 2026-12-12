import { afterEach, describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";

describe("propertyRuns", () => {
  const original = process.env.MOLAT_PROPERTY_RUNS;
  afterEach(() => {
    if (original === undefined) delete process.env.MOLAT_PROPERTY_RUNS;
    else process.env.MOLAT_PROPERTY_RUNS = original;
  });

  it("uses MOLAT_PROPERTY_RUNS when it is a positive integer", () => {
    process.env.MOLAT_PROPERTY_RUNS = "1000";
    expect(propertyRuns()).toBe(1000);
  });

  it("falls back to 100 when unset or invalid", () => {
    delete process.env.MOLAT_PROPERTY_RUNS;
    expect(propertyRuns()).toBe(100);
    process.env.MOLAT_PROPERTY_RUNS = "lots";
    expect(propertyRuns()).toBe(100);
  });
});
