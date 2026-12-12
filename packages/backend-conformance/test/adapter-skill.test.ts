// The adapter skill (skills/molat-backend-adapter) names kit rules, kit exports and docs pages. They must exist, so
// the skill can't send a coding agent after something renamed or removed.
import { existsSync, readFileSync } from "node:fs";
import { backendErrorKinds } from "@molat/backend";
import { describe, expect, it } from "vitest";
import * as kit from "../src/index.ts";

const root = new URL("../../../", import.meta.url);
const skill = readFileSync(new URL("skills/molat-backend-adapter/SKILL.md", root), "utf8");
const ruleIds = new Set([...kit.updateChannelRules, ...kit.presenceChannelRules, ...kit.documentStoreRules].map((rule) => rule.id));

describe("the backend adapter skill", () => {
  it("has a name and a description", () => {
    expect(skill).toMatch(/^---\nname: molat-backend-adapter\ndescription: .{50,}\n---\n/);
  });

  it("names only rules the kit has", () => {
    const named = [...skill.matchAll(/(?:rule |"|`)([a-z]+(?:-[a-z]+)+)(?:[,)"`])/g)].map((match) => match[1]!)
      // Error kinds and roles are spelled the same way; only rule-like names are checked.
      .filter((id) => !(backendErrorKinds as readonly string[]).includes(id) && /^(cursor|survives|restore|compaction|stale|republishes|stated|too-big)/.test(id));
    expect(named.length).toBeGreaterThan(3);
    for (const id of named) expect(ruleIds, id).toContain(id);
  });

  it("names only functions the kit exports", () => {
    for (const name of skill.match(/\bdescribe(?:UpdateChannel|PresenceChannel|DocumentStore)\b/g) ?? []) expect(kit, name).toHaveProperty(name);
  });

  it("points at docs pages that exist", () => {
    for (const page of skill.match(/\b[a-z-]+\.md\b/g) ?? []) {
      if (page === "SKILL.md") continue;
      expect(existsSync(new URL(`docs/backend/${page}`, root)) || existsSync(new URL(`packages/backend-conformance/${page}`, root)), page).toBe(true);
    }
  });
});
