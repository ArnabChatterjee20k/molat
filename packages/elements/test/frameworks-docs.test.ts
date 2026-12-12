// docs/frameworks.md shows each framework's tested fixture; this keeps the two identical.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const docs = readFileSync(new URL("../../../docs/frameworks.md", import.meta.url), "utf8");
const fixture = (name: string) => readFileSync(new URL(`./frameworks/fixtures/${name}`, import.meta.url), "utf8").trimEnd();

describe("docs/frameworks.md", () => {
  const shown = [...docs.matchAll(/<!-- fixture: (\S+) -->\n```\w+\n([\s\S]*?)\n```/g)];

  it("shows the React, Vue and Svelte fixtures", () => {
    expect(shown.map((match) => match[1])).toEqual(["Editor.tsx", "ServerRenderedEditor.tsx", "Editor.vue", "Editor.svelte"]);
  });

  it.each(shown.map((match) => [match[1]!, match[2]!]))("shows %s exactly as tested", (name, code) => {
    expect(code).toBe(fixture(name));
  });
});
