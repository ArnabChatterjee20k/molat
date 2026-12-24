import { expect, test } from "vitest";
import * as Y from "yjs";
import { countSteps, countStepsAsync, LINEAR_LIMIT, loadCounted, measureGrowth, measureGrowthAsync } from "./step-count.ts";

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

const listFromEach =
  (search: (items: readonly number[], missing: number) => unknown) =>
  (input: string): number => {
    const items = Array.from(input, (_, i) => i);
    for (const item of items) search(items, -1 - item);
    return items.length;
  };

test("one pass over the input grows 8x for 8x the input", () => {
  const growth = measureGrowth(() => readOnce(text(1_000)), () => readOnce(text(8_000)));
  expect(growth.ratio, growth.text).toBeGreaterThan(7);
  expect(growth.ratio, growth.text).toBeLessThan(9);
});

test.each([
  ["a loop", rescanFromEach],
  ["a built-in string search", searchFromEach],
  ["Array.includes", listFromEach((items, missing) => items.includes(missing))],
  ["Array.indexOf", listFromEach((items, missing) => items.indexOf(missing))],
  ["Array.lastIndexOf", listFromEach((items, missing) => items.lastIndexOf(missing))],
])("rescanning with %s from every character is over the limit", (_name, rescan) => {
  const growth = measureGrowth(() => rescan(text(1_000)), () => rescan(text(8_000)));
  expect(growth.ratio, growth.text).toBeGreaterThan(LINEAR_LIMIT);
});

test("the array searches find the same while they are counted, and count only the items they look at", () => {
  const items = [3, Number.NaN, 5, 3, 7];
  const searches = () => [
    items.includes(5), items.includes(5, 3), items.includes(5, -3), items.includes(Number.NaN), items.includes(9),
    items.indexOf(3), items.indexOf(3, 1), items.indexOf(3, -2), items.indexOf(Number.NaN),
    items.lastIndexOf(3), items.lastIndexOf(3, 2), items.lastIndexOf(3, -3), items.lastIndexOf(3, -9), items.lastIndexOf(9),
  ];
  let found: unknown[] = [];
  countSteps(() => (found = searches()));
  expect(found).toEqual(searches());
  const long = Array.from({ length: 100_000 }, (_, i) => i);
  const first = countSteps(() => long.includes(1));
  expect(countSteps(() => long.includes(90_000)) - first).toBeGreaterThan(80_000);
  expect(countSteps(() => long.lastIndexOf(99_990))).toBeLessThan(1_000);
});

test("work that waits is counted to its end, before and after the wait", async () => {
  const afterWaiting = (work: (input: string) => number, length: number) => async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return work(text(length));
  };
  const once = await measureGrowthAsync(afterWaiting(readOnce, 1_000), afterWaiting(readOnce, 8_000));
  expect(once.ratio, once.text).toBeGreaterThan(7);
  expect(once.ratio, once.text).toBeLessThan(9);
  for (const rescan of [rescanFromEach, searchFromEach]) {
    const growth = await measureGrowthAsync(afterWaiting(rescan, 1_000), afterWaiting(rescan, 8_000));
    expect(growth.ratio, growth.text).toBeGreaterThan(LINEAR_LIMIT);
  }
});

test("counting puts the built-in searches back, also when the work throws", async () => {
  const { indexOf, lastIndexOf, includes } = String.prototype;
  const list = { indexOf: Array.prototype.indexOf, lastIndexOf: Array.prototype.lastIndexOf, includes: Array.prototype.includes };
  expect(() =>
    countSteps(() => {
      throw new Error("stopped");
    }),
  ).toThrow("stopped");
  await expect(countStepsAsync(async () => Promise.reject(new Error("stopped later")))).rejects.toThrow("stopped later");
  expect(String.prototype.indexOf).toBe(indexOf);
  expect(String.prototype.lastIndexOf).toBe(lastIndexOf);
  expect(String.prototype.includes).toBe(includes);
  for (const name of ["indexOf", "lastIndexOf", "includes"] as const) {
    expect(Array.prototype[name]).toBe(list[name]);
    // An assignment that made it enumerable would show up in every `for...in` over an array.
    expect(Object.getOwnPropertyDescriptor(Array.prototype, name)?.enumerable).toBe(false);
  }
});

test("an installed package's steps count only when it is named", async () => {
  const doc = new Y.Doc();
  const list = doc.getArray<number>("list");
  for (let i = 0; i < 1_000; i++) list.insert(0, [i]); // 1,000 items, which reading walks
  const read = () => list.toArray();
  expect(countSteps(() => (readOnce("a"), read()))).toBeLessThan(100);
  await loadCounted(async () => undefined, ["yjs"]);
  expect(countSteps(read)).toBeGreaterThan(1_000);
  await loadCounted(async () => undefined);
});
