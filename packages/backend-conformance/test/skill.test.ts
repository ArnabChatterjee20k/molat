// The adapter skill quotes the kit's failure messages and rule ids; they must stay true as the rules change.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { documentStoreRules } from "../src/document-store-rules.ts";
import { presenceChannelRules } from "../src/presence-channel-rules.ts";
import { updateChannelRules } from "../src/update-channel-rules.ts";

const skill = readFileSync(new URL("../../../skills/molat-backend-adapter/SKILL.md", import.meta.url), "utf8");
const sources = ["document-store-rules.ts", "presence-channel-rules.ts", "update-channel-rules.ts", "support.ts"]
  .map((file) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"))
  .join("\n");
const ruleIds = new Set([...updateChannelRules, ...presenceChannelRules, ...documentStoreRules].map((rule) => rule.id));

describe("skills/molat-backend-adapter", () => {
  it("quotes only failure messages the kit has", () => {
    const table = skill.slice(skill.indexOf("| Failure says |"), skill.indexOf("Flaky failures count"));
    const firstCells = [...table.matchAll(/^\| (.+?) \|/gm)].map((match) => match[1]!).filter((cell) => cell.startsWith("`"));
    expect(firstCells.length).toBeGreaterThan(10);
    const fragments = firstCells.flatMap((cell) => [...cell.matchAll(/`([^`]+)`/g)].flatMap((span) => span[1]!.split("...").map((part) => part.trim())).filter((part) => part.length > 3));
    expect(fragments.filter((fragment) => !sources.includes(fragment))).toEqual([]);
  });

  it("names only rules the kit has", () => {
    const named = new Set([...skill.matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)].map((match) => match[1]!));
    // Kebab-case names in the skill that aren't rules: error kinds, roles and package names.
    const otherTerms = new Set(["signed-out", "rate-limited", "too-large", "not-found", "molat-server", "node-appwrite", "firebase-admin", "drizzle-orm"]);
    const rules = [...named].filter((name) => !otherTerms.has(name));
    expect(rules.length).toBeGreaterThanOrEqual(3);
    expect(rules.filter((name) => !ruleIds.has(name))).toEqual([]);
  });
});
