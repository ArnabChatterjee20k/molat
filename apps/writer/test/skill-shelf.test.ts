import { describe, expect, test } from "vitest";
import { parseSkill, skillLimits } from "../src/skill.ts";
import type { Skill } from "../src/skill.ts";
import { createSkillShelf } from "../src/skill-shelf.ts";

function skill(name: string, body = "Be brief."): Skill {
  const parsed = parseSkill(`---\nname: ${name}\n---\n${body}\n`);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
}

describe("the skill shelf", () => {
  test("a skill is installed off, turned on and off, and removing it turns it off", () => {
    const shelf = createSkillShelf();
    let changes = 0;
    shelf.subscribe(() => changes++);
    const plain = skill("Plain English");
    expect(shelf.install(plain).ok).toBe(true);
    expect(shelf.installed()).toEqual([plain]);
    expect(shelf.active()).toEqual([]);
    expect(shelf.setActive(plain.id, true).ok).toBe(true);
    expect(shelf.active()).toEqual([plain]);
    expect(shelf.isActive(plain.id)).toBe(true);
    expect(shelf.setActive(plain.id, false).ok).toBe(true);
    expect(shelf.active()).toEqual([]);
    shelf.setActive(plain.id, true);
    shelf.remove(plain.id);
    expect(shelf.installed()).toEqual([]);
    expect(shelf.isActive(plain.id)).toBe(false);
    expect(changes).toBe(5);
  });

  test("installing the same id again replaces the skill and keeps it on", () => {
    const shelf = createSkillShelf();
    shelf.install(skill("Voice", "Old."));
    shelf.setActive("voice", true);
    shelf.install(skill("Voice", "New."));
    expect(shelf.installed()).toHaveLength(1);
    expect(shelf.active()[0]!.body).toBe("New.");
  });

  test("active skills keep install order, and an unknown skill cannot be turned on", () => {
    const shelf = createSkillShelf();
    shelf.install(skill("B"));
    shelf.install(skill("A"));
    shelf.setActive("a", true);
    shelf.setActive("b", true);
    expect(shelf.active().map((one) => one.name)).toEqual(["B", "A"]);
    const unknown = shelf.setActive("nope", true);
    expect(!unknown.ok && unknown.error.code).toBe("unknown_skill");
  });

  test("the limits on installed skills, skills on, and text on are kept", () => {
    const shelf = createSkillShelf();
    for (let index = 0; index < skillLimits.maxInstalled; index++) expect(shelf.install(skill(`Skill ${index}`)).ok).toBe(true);
    const tooMany = shelf.install(skill("One more"));
    expect(!tooMany.ok && tooMany.error.code).toBe("too_many_skills");
    for (let index = 0; index < skillLimits.maxActive; index++) expect(shelf.setActive(`skill-${index}`, true).ok).toBe(true);
    const tooManyOn = shelf.setActive("skill-9", true);
    expect(!tooManyOn.ok && tooManyOn.error.code).toBe("too_many_active");

    const heavy = createSkillShelf();
    for (const name of ["X", "Y", "Z"]) heavy.install(skill(name, "w".repeat(30_000)));
    expect(heavy.setActive("x", true).ok).toBe(true);
    expect(heavy.setActive("y", true).ok).toBe(true);
    const tooLong = heavy.setActive("z", true);
    expect(!tooLong.ok && tooLong.error.code).toBe("too_much_skill_text");
    expect(heavy.active()).toHaveLength(2);
  });
});
