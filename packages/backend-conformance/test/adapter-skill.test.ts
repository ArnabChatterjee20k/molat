// The adapter skill (packages/backend-conformance/skills/molat-backend-adapter) names kit rules, roles, error kinds, kit
// exports, docs pages, example and package paths, and the failure phrase of a known gap. They must exist, and be reachable
// from the installed package, so the skill can't send a coding agent after something renamed or removed.
import { existsSync, readFileSync, statSync } from "node:fs";
import { backendErrorKinds } from "@molat/backend";
import { describe, expect, it } from "vitest";
import { checkRule } from "../src/describe.ts";
import * as kit from "../src/index.ts";
import { memorySubjects } from "./subjects.ts";

const root = new URL("../../../", import.meta.url);
const packageRoot = new URL("packages/backend-conformance/", root);
const skillUrl = new URL("skills/molat-backend-adapter/SKILL.md", packageRoot);
const skill = readFileSync(skillUrl, "utf8");
const repositoryUrl = "https://github.com/ArnabChatterjee20k/molat/";
const link = /\[[^\]\n]*\]\(([^)\s]+)\)/g;
// The skill sends its reader to the kit's README, so that page's links have to work from the installed package too.
const readmeUrl = new URL("README.md", packageRoot);
const linkedFrom = (page: URL) => [...readFileSync(page, "utf8").matchAll(link)].map((match) => ({ target: match[1]!, page }));
const links = [...linkedFrom(skillUrl), ...linkedFrom(readmeUrl)];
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
 * (`knownGaps: { "rule-id": ... }`). One pass that stops at the object's closing brace. Comments, strings and
 * regular-expression literals are skipped, so a comma or brace inside one doesn't count. A key is a name, a quoted
 * name, or a shorthand name (`{ settleMs }`).
 */
function topLevelKeys(source: string, start: number): string[] {
  let depth = 1;
  const entries: string[] = [];
  let entry = "";
  let i = start;
  while (i < source.length && depth > 0) {
    const char = source[i]!;
    const next = source[i + 1];
    if (char === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'" || char === "`" || char === "/") {
      // A string or a regular expression literal, up to its closing mark (on the same line, except a template).
      let end = i + 1;
      while (end < source.length && source[end] !== char && (char === "`" || source[end] !== "\n")) end += source[end] === "\\" ? 2 : 1;
      end++;
      if (depth === 1) entry += source.slice(i, end);
      i = end;
      continue;
    }
    const isBracket = "{[()]}".includes(char);
    if ("{[(".includes(char)) depth++;
    else if ("}])".includes(char)) depth--;
    if (depth === 1 && char === ",") {
      entries.push(entry);
      entry = "";
    } else if (depth === 1 && !isBracket) entry += char;
    i++;
  }
  entries.push(entry);
  return entries.flatMap((text) => {
    const match = /^\s*(?:(\w+)|"([^"]*)"|'([^']*)')\s*(?::|$)/.exec(text);
    const name = match?.[1] ?? match?.[2] ?? match?.[3];
    return name === undefined ? [] : [name];
  });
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
    for (const name of skill.match(/\bdescribe(?:UpdateChannel|PresenceChannel|DocumentStore|CommentStore|SuggestionDetailsStore)\b/g) ?? []) expect(kit, name).toHaveProperty(name);
  });

  it("links, with the kit's README, only to files of the package and to files of the repository", () => {
    // The skill is read from node_modules, where the repository's docs and examples don't exist.
    const published = (JSON.parse(readFileSync(new URL("package.json", packageRoot), "utf8")) as { files: string[] }).files;
    const inRepository: string[] = [];
    const inPackage: string[] = [];
    for (const { target, page } of links) {
      if (target.startsWith(repositoryUrl)) {
        const [, kind, path] = /^(blob|tree)\/main\/([\w./-]+)$/.exec(target.slice(repositoryUrl.length)) ?? [];
        expect(path, target).toBeDefined();
        const file = new URL(path!, root);
        expect(existsSync(file), target).toBe(true);
        expect(statSync(file).isDirectory() ? "tree" : "blob", target).toBe(kind);
        inRepository.push(path!);
        continue;
      }
      const file = new URL(target, page);
      expect(file.href.startsWith(packageRoot.href), `${target} is outside the package`).toBe(true);
      expect(existsSync(file), target).toBe(true);
      const topLevel = file.href.slice(packageRoot.href.length).split("/")[0];
      expect(published, `${target} is not published`).toContain(topLevel);
      inPackage.push(target);
    }
    expect(inRepository.filter((path) => path.startsWith("docs/backend/")).length).toBeGreaterThan(5);
    expect(inRepository.filter((path) => path.startsWith("examples/")).length).toBeGreaterThan(3);
    expect(inPackage.length).toBeGreaterThan(1);
  });

  it("names a page or a repository path only as a link", () => {
    for (const page of [skill, readFileSync(readmeUrl, "utf8")]) {
      expect(page.replace(link, "").match(/\b(?:docs|examples|packages)\/[\w./-]+|[\w-]+\.md\b/g) ?? []).toEqual([]);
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

  it("quotes the failure phrase of a known gap as the rule really fails", async () => {
    // The flawed memory backend that breaks each quoted rule the way the skill's example describes.
    const flawFor: Record<string, "beyond-accepted"> = { "cursors-checked": "beyond-accepted" };
    const quoted = [...skill.matchAll(/"([a-z]+(?:-[a-z]+)*)":\s*\{[^}]*?failsWith:\s*\/((?:\\.|[^/\\])+)\/([a-z]*)/g)];
    expect(quoted.length).toBeGreaterThan(0);
    for (const [, ruleId, pattern, flags] of quoted) {
      const flaw = flawFor[ruleId!];
      expect(flaw, `add a flawed backend for the quoted rule ${ruleId} to flawFor`).toBeDefined();
      const rule = kit.updateChannelRules.find((candidate) => candidate.id === ruleId)!;
      const gap = { reason: "tracked", failsWith: new RegExp(pattern!, flags) };
      // checkRule passes only when the rule fails and its own message matches the phrase.
      await checkRule(rule, memorySubjects(flaw!).updates, { timeoutMs: 500 }, gap);
    }
  });

  it("ships the skill with the package, and keeps a pointer at skills/", () => {
    const manifest = JSON.parse(readFileSync(new URL("packages/backend-conformance/package.json", root), "utf8")) as { files?: string[] };
    expect(manifest.files).toContain("skills");
    const pointer = readFileSync(new URL("skills/molat-backend-adapter/SKILL.md", root), "utf8");
    const descriptionOf = (text: string) => /^description: (.+)$/m.exec(text)?.[1];
    expect(descriptionOf(pointer)).toBe(descriptionOf(skill));
    expect(pointer).toContain("packages/backend-conformance/skills/molat-backend-adapter/SKILL.md");
  });
});

describe("topLevelKeys", () => {
  const keysOf = (object: string) => topLevelKeys(object, object.indexOf("{") + 1);

  it("reads a key that follows a line comment", () => {
    expect(keysOf("{ timeoutMs: 5000, // kit options\n  settleMs: 1000 });")).toEqual(["timeoutMs", "settleMs"]);
  });

  it("reads quoted and shorthand keys", () => {
    expect(keysOf(`{ "timeoutMs": 1, 'seed': 2, knownGaps, ...rest });`)).toEqual(["timeoutMs", "seed", "knownGaps"]);
    expect(keysOf("{ settleMs });")).toEqual(["settleMs"]);
  });

  it("leaves out nested keys, and is not thrown by brackets, commas or apostrophes in strings, comments and patterns", () => {
    const source = `{ seed: 1, /* a, } comment */ knownGaps: { "rule-id": { reason: "a, b }", failsWith: /backend's, {position/ } }, // it's, here }
      timeoutMs: 1 });`;
    expect(keysOf(source)).toEqual(["seed", "knownGaps", "timeoutMs"]);
  });
});
