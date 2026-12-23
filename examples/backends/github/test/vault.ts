// The example vault, as the repository of a fake GitHub.
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { createFakeGitHub, type FakeGitHub } from "../../../../packages/backend-git/test/github-fake.ts";

const vault = join(import.meta.dirname, "..", "vault");

export function gitHubWithVault(): FakeGitHub {
  const github = createFakeGitHub();
  for (const entry of readdirSync(vault, { recursive: true, encoding: "utf8" })) {
    if (entry.endsWith(".md")) github.commitFile(`vault/${entry.split(sep).join("/")}`, readFileSync(join(vault, entry)), `Add ${entry}`);
  }
  return github;
}
