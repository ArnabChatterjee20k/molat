import { expect, test } from "vitest";
import { countSteps, LINEAR_LIMIT, loadCounted, measureGrowth } from "./step-count.ts";

await loadCounted(async () => undefined);

const text = (length: number): string => "a".repeat(length);

const readOnce = (input: string): number => {
  let seen = 0;
  for (let i = 0; i < input.length; i++) if (input.charCodeAt(i) === 97) seen++;
  return seen;
};

const rescanFromEach = (input: string): number => {
  let seen = 0;
  for (let i = 0; i < input.length; i++) for (let j = i; j < input.length; j++) seen++;
  return seen;
};

const searchFromEach = (input: string): number => {
  let missing = 0;
  for (let i = 0; i < input.length; i++) if (input.indexOf("b", i) === -1) missing++;
  return missing;
};

test("one pass over the input grows 8x for 8x the input", () => {
  const growth = measureGrowth(() => readOnce(text(1_000)), () => readOnce(text(8_000)));
  expect(growth.ratio, growth.text).toBeGreaterThan(7);
  expect(growth.ratio, growth.text).toBeLessThan(9);
});

test.each([
  ["a loop", rescanFromEach],
  ["a built-in string search", searchFromEach],
])("rescanning with %s from every character is over the limit", (_name, rescan) => {
  const growth = measureGrowth(() => rescan(text(1_000)), () => rescan(text(8_000)));
  expect(growth.ratio, growth.text).toBeGreaterThan(LINEAR_LIMIT);
});

test("counting puts the built-in string searches back, also when the work throws", () => {
  const { indexOf, lastIndexOf, includes } = String.prototype;
  expect(() =>
    countSteps(() => {
      throw new Error("stopped");
    }),
  ).toThrow("stopped");
  expect(String.prototype.indexOf).toBe(indexOf);
  expect(String.prototype.lastIndexOf).toBe(lastIndexOf);
  expect(String.prototype.includes).toBe(includes);
});
