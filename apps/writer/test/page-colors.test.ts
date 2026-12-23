import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { contrast, parsePaint, resolveLightDark } from "../../../test-support/contrast.ts";

const page = readFileSync(new URL("../index.html", import.meta.url), "utf8");

it("the main button's text keeps 4.5:1 contrast on the accent colour, in light and in dark", () => {
  const accent = /--accent: (light-dark\(.+?\));/.exec(page)![1]!;
  const text = /button\.primary \{[^}]*?[ ;]color: ([^;]+);/.exec(page)![1]!;
  for (const scheme of ["light", "dark"] as const) {
    expect(contrast(parsePaint(resolveLightDark(text, scheme)).color, parsePaint(resolveLightDark(accent, scheme)).color), scheme).toBeGreaterThanOrEqual(4.5);
  }
});
