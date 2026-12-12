import { describe, expect, test } from "vitest";
import { fromHTML, fromMarkdown, validateDoc } from "../src/index.ts";
import { schema } from "./schema.ts";

// 500 ms on CI. Locally many agents share one saturated machine, so allow 4x there; the old
// quadratic reader took 20 s and then overflowed the stack on the same input.
const budget = process.env.CI ? 500 : 2_000;

/** Times a read after one warm-up run, so JIT compilation is not counted. */
const timed = <T>(read: () => T): { result: T; ms: number } => {
  read();
  const start = performance.now();
  const result = read();
  return { result, ms: performance.now() - start };
};

describe("readers stay linear and never throw on hostile input", () => {
  test("10k unclosed fallback openers read in under 500 ms, each as its own block", () => {
    const { result, ms } = timed(() => fromMarkdown("<!-- block:callout -->\n\n".repeat(10_000) + "last\n", schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.blocks.at(-1)).toMatchObject({ type: "paragraph", content: [{ text: "last" }] });
  });

  test("an unclosed opener does not swallow the blocks after it", () => {
    const result = fromMarkdown("<!-- block:callout -->\n\nafter\n", schema);
    // Read as a self-closing fallback block.
    expect(result.ok && result.value.blocks.map((b) => b.type)).toEqual(["callout", "paragraph"]);
  });

  test("fallback blocks nested past the limit are an error, not a crash", () => {
    const markdown = "<!-- block:callout -->\n".repeat(5_000) + "x\n" + "<!-- /block:callout -->\n".repeat(5_000);
    const { result, ms } = timed(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_deep" } });
  });

  test("Markdown nested past the limit is an error, not a crash", () => {
    const result = fromMarkdown(`${">".repeat(2_000)} x\n`, schema);
    expect(result).toMatchObject({ ok: false, error: { code: "too_deep" } });
  });

  test("20k nested spans in HTML are an error, not a crash", () => {
    const { result, ms } = timed(() => fromHTML("<span>".repeat(20_000) + "<p>x</p>", schema));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_deep" } });
  });

  test("validateDoc reports a too-deep document instead of overflowing", () => {
    let block: Record<string, unknown> = { id: "p", type: "paragraph", content: [] };
    for (let i = 0; i < 20_000; i++) block = { id: `q${i}`, type: "blockquote", children: [block] };
    const result = validateDoc({ blocks: [block] }, schema);
    expect(result.ok ? [] : (result.error.details!.problems as { code: string }[]).map((p) => p.code)).toContain("too_deep");
  });
});
