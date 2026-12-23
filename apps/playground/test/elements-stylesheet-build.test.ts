import { resolve } from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";

it("a default Vite 8 build keeps light-dark() in the elements' stylesheet, so a page with no declared color-scheme still gets colours", async () => {
  const input = resolve(import.meta.dirname, "../../../packages/elements/styles.css");
  const result = await build({ configFile: false, logLevel: "silent", build: { write: false, rollupOptions: { input } } });
  const { output } = [result].flat()[0] as { output: { fileName: string; source?: string | Uint8Array }[] };
  const css = String(output.find(({ fileName }) => fileName.endsWith(".css"))!.source);
  expect(css).toContain("--molat-surface:light-dark(#fff,#1f1f23)");
  expect(css).not.toContain("--lightningcss-light,");
});
