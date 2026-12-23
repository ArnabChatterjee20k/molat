import { expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { readKeptSkills } from "../src/kept-draft.ts";
import { createSkillShelf } from "../src/skill-shelf.ts";
import { skillLimits } from "../src/skill.ts";

const textOf = (name: string, body = "Be brief.") => `---\nname: ${name}\n---\n${body}\n`;

test("kept skills come back in order, on or off as they were, and what is not a skill is left out", () => {
  const texts = new Map<string, unknown>([["b", textOf("B")], ["a", textOf("A")], ["number", 7], ["broken", "no front matter"], ["huge", textOf("Huge", "x".repeat(skillLimits.maxChars))]]);
  const list = [{ id: "b", isOn: true }, { id: "a", isOn: "yes" }, null, 3, "a", { id: 4 }, { id: "__proto__", isOn: true }, { id: "number" }, { id: "broken" }, { id: "huge" }, { id: "gone" }];
  expect(readKeptSkills(list, (id) => texts.get(id)).map(({ skill, isOn }) => [skill.name, isOn])).toEqual([["B", true], ["A", false]]);
  for (const notList of [undefined, null, 5, "x", { length: 3 }]) expect(readKeptSkills(notList, () => textOf("A"))).toEqual([]);
});

test("a shelf is restored within the limits and tells its listeners once", () => {
  const shelf = createSkillShelf();
  let changes = 0;
  shelf.subscribe(() => changes++);
  const kept = readKeptSkills(Array.from({ length: 5_000 }, (_, index) => ({ id: `s${index}`, isOn: true })), (id) => textOf(id));
  expect(kept).toHaveLength(skillLimits.maxInstalled);
  shelf.restore(kept);
  expect(shelf.installed()).toHaveLength(skillLimits.maxInstalled);
  expect(shelf.active()).toHaveLength(skillLimits.maxActive);
  shelf.restore(kept.slice(0, 1));
  expect(shelf.installed().map((skill) => skill.name)).toEqual(["s0"]);
  expect(changes).toBe(2);
});

test("hostile stored values are read within the time budget", () => {
  let deep: unknown = [];
  for (let level = 0; level < 100_000; level++) deep = [deep];
  const list = [deep, ...Array.from({ length: 500_000 }, () => ({ id: "x", isOn: true, more: deep }))];
  for (const hostile of [`---\n${"a: b\n".repeat(80_000)}`, "-".repeat(400_000), textOf("X", "```".repeat(10_000))]) {
    const run = () => readKeptSkills(list, () => hostile);
    run();
    expect(timeFastest(run).ms).toBeLessThan(timeBudgetMs());
  }
});
