import { readdirSync } from "node:fs";
import { matchesGlob } from "node:path";
import { describe, expect, it } from "vitest";
import config from "../vite.config.ts";

describe("the dev server", () => {
  it("looks for dependencies in every page before it starts, so opening one never reloads the others", () => {
    const entries = [config.optimizeDeps?.entries ?? []].flat();
    const pages = readdirSync(new URL("..", import.meta.url)).filter((file) => file.endsWith(".html"));
    expect(pages).toContain("bench.html");
    expect(pages.filter((page) => !entries.some((entry) => matchesGlob(page, entry)))).toEqual([]);
  });
});
