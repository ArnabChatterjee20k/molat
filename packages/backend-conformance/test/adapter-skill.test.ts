// The adapter skill (skills/molat-backend-adapter) names kit rules, roles, error kinds, kit exports and docs pages.
// They must exist, so the skill can't send a coding agent after something renamed or removed.
import { existsSync, readFileSync } from "node:fs";
import { backendErrorKinds } from "@molat/backend";
import { describe, expect, it } from "vitest";
import * as kit from "../src/index.ts";

const root = new URL("../../../", import.meta.url);
const skill = readFileSync(new URL("skills/molat-backend-adapter/SKILL.md", root), "utf8");
const ruleIds = [...kit.updateChannelRules, ...kit.presenceChannelRules, ...kit.documentStoreRules].map((rule) => rule.id);
const roles: readonly kit.Role[] = ["editor", "reader", "outsider", "signed-out"];
const knownNames = new Set<string>([...ruleIds, ...roles, ...backendErrorKinds]);

describe("the backend adapter skill", () => {
  it("has a name and a description", () => {
    expect(skill).toMatch(/^---\nname: molat-backend-adapter\ndescription: .{50,}\n---\n/);
  });

  it("names only rules, roles and error kinds that exist", () => {
    // Every hyphenated name in code, in quotes, or after "rule ", and every single-word rule id in code.
    const hyphenated = [...skill.matchAll(/(?:`|"|rule )([a-z]+(?:-[a-z]+)+)(?=[`",)])/g)].map((match) => match[1]!);
    const singleWord = [...skill.matchAll(/`([a-z]+)`/g)].map((match) => match[1]!).filter((name) => ruleIds.some((id) => !id.includes("-") && id === name));
    expect(hyphenated.length).toBeGreaterThan(3);
    for (const name of [...hyphenated, ...singleWord]) expect(knownNames, name).toContain(name);
  });

  it("names only functions the kit exports", () => {
    for (const name of skill.match(/\bdescribe(?:UpdateChannel|PresenceChannel|DocumentStore)\b/g) ?? []) expect(kit, name).toHaveProperty(name);
  });

  it("points at docs that exist, by the path it gives", () => {
    const pages = [...skill.matchAll(/`([\w./-]+\.md)`/g)].map((match) => match[1]!);
    expect(pages.length).toBeGreaterThan(5);
    for (const page of pages) {
      // A bare page name is one of docs/backend's, as the skill introduces them.
      const path = page.includes("/") ? page : `docs/backend/${page}`;
      expect(existsSync(new URL(path, root)), path).toBe(true);
    }
  });
});
