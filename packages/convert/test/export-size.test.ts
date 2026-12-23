// Block objects put together in code that don't make a tree (#612).
import { describe, expect, it } from "vitest";
import type { Block } from "@molat/engine";
import { exportDocx, exportEpub, exportOdt, exportPptx, ExportError, maxExportBlocks } from "../src/index.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { doc, p, quote, text } from "./kit.ts";

const exports = [
  ["exportDocx", exportDocx],
  ["exportEpub", (input) => exportEpub(input, { title: "t" })],
  ["exportOdt", exportOdt],
  ["exportPptx", exportPptx],
] as const satisfies readonly (readonly [string, (input: ReturnType<typeof doc>) => Promise<Uint8Array>])[];

describe.each(exports)("%s", (_name, exportFile) => {
  it.each([60, 5_000])("refuses a block shared on every one of %i levels, in time", async (levels) => {
    let shared: Block = p(text("bottom"));
    for (let level = 0; level < levels; level++) shared = quote(shared, shared);
    const run = () => expect(exportFile(doc(shared))).rejects.toMatchObject({ name: "ExportError", code: "too_large", message: expect.stringContaining(String(maxExportBlocks)), fix: expect.any(String) });
    await run();
    const { ms } = await timeFastestAsync(run);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses a block inside itself, right away or further down, and names it", async () => {
    for (const depth of [0, 3, 500]) {
      const children: Block[] = [p(text("a"))];
      const loop: Block = { id: "loop", type: "blockquote", children };
      let inner = loop;
      for (let level = 0; level < depth; level++) inner = quote(inner);
      children.push(inner);
      const failure = await exportFile(doc(p(text("before")), loop)).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ExportError);
      expect(failure).toMatchObject({ code: "circular", message: 'Block "loop" is inside itself.' });
    }
  });

  it("writes a block that is in two places, once in each", async () => {
    const twice = quote(p(text("again")));
    await expect(exportFile(doc(twice, quote(twice, twice)))).resolves.toBeInstanceOf(Uint8Array);
  });
});
