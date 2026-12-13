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
// What goes in the kit's options (the third argument) and what goes on a subject. Listing every key through
// `satisfies Record<keyof ...>` makes the type checker fail this file when either type gains or loses one.
const kitOptionNames = new Set(Object.keys({ timeoutMs: true, seed: true, knownGaps: true } satisfies Record<keyof kit.KitOptions, true>));
const subjectFieldNames = new Set([
  ...Object.keys({ open: true, roles: true, maxUpdateBytes: true, cursorBeyond: true, backup: true, restart: true, settleMs: true } satisfies Record<keyof kit.UpdateChannelSubject, true>),
  ...Object.keys({ open: true, roles: true, isIdentityVerified: true, displayNameOf: true, drop: true, advanceTime: true, settleMs: true } satisfies Record<keyof kit.PresenceChannelSubject, true>),
  ...Object.keys({ open: true, roles: true, restart: true, settleMs: true } satisfies Record<keyof kit.DocumentStoreSubject, true>),
]);
/**
 * The keys of the object literal whose `{` ends just before `start`, leaving out keys of objects nested in it
 * (`knownGaps: { "rule-id": ... }`). One pass that stops at the object's closing brace.
 */
function topLevelKeys(source: string, start: number): string[] {
  let depth = 1;
  let topLevel = "";
  for (let i = start; i < source.length && depth > 0; i++) {
    const char = source[i]!;
    if ("{[(".includes(char)) depth++;
    else if ("}])".includes(char)) depth--;
    else if (depth === 1) topLevel += char;
  }
  return [...topLevel.matchAll(/(?:^|,)\s*(\w+)\s*:/g)].map((match) => match[1]!);
}

/** The skill's prose, without its code samples. */
const prose = skill.replace(/^```[\s\S]*?^```$/gm, "");

describe("the backend adapter skill", () => {
  it("has a name and a description", () => {
    expect(skill).toMatch(/^---\nname: molat-backend-adapter\ndescription: .{50,}\n---\n/);
  });

  it("names only rules, roles and error kinds that exist", () => {
    // Every hyphenated name in code, in quotes, or after "rule ". (A single-word name can't be told from an ordinary
    // word, so the skill names rules only by hyphenated ids.)
    const hyphenated = [...skill.matchAll(/(?:`|"|rule )([a-z]+(?:-[a-z]+)+)(?=[`",)])/g)].map((match) => match[1]!);
    expect(hyphenated.length).toBeGreaterThan(3);
    for (const name of hyphenated) expect(knownNames, name).toContain(name);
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

  it("passes only kit options as the kit's options", () => {
    // The options object a sample passes after the subject: `}, { name: ...` or `subject, {` then `name: ...` on the next line.
    const passed = [...skill.matchAll(/(?:\}|subject),\s*\{/g)].flatMap((match) => topLevelKeys(skill, match.index + match[0].length));
    expect(passed.length).toBeGreaterThan(1);
    for (const name of passed) expect(kitOptionNames, name).toContain(name);
  });

  it("says where each setting goes when it names a kit option and a subject field together", () => {
    // `settleMs` is on the subject, `timeoutMs` in the kit's options. Named in one breath, an agent puts both in the
    // same place, and a misplaced one is silently ignored (vitest doesn't type-check).
    for (const line of prose.split("\n")) {
      const names = [...line.matchAll(/`(\w+)`/g)].map((match) => match[1]!);
      const options = names.filter((name) => kitOptionNames.has(name) && !subjectFieldNames.has(name));
      const fields = names.filter((name) => subjectFieldNames.has(name) && !kitOptionNames.has(name));
      if (options.length === 0 || fields.length === 0) continue;
      expect(line, `${options.join(", ")} and ${fields.join(", ")}`).toMatch(/kit option/);
      expect(line, `${options.join(", ")} and ${fields.join(", ")}`).toMatch(/subject/);
    }
  });
});
