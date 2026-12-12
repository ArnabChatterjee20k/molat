// Hostile CSV text of a few hundred KB must be read, or refused with ChartError, within budget.

import { describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { ChartError, readCsv } from "../src/index.ts";

const SIZE = 400_000;

function timed(run: () => void): { ms: number; error: unknown } {
  let error: unknown;
  const attempt = () => {
    try {
      run();
    } catch (caught) {
      error = caught;
    }
  };
  attempt(); // warm up
  error = undefined;
  const start = performance.now();
  attempt();
  return { ms: performance.now() - start, error };
}

const cases: { name: string; text: string; code?: string }[] = [
  { name: "an unclosed quote", text: `"${"a".repeat(SIZE)}`, code: "unclosed_quote" },
  { name: "many openers, no closer", text: `x,"${"a,".repeat(SIZE / 2)}`, code: "unclosed_quote" },
  { name: "quote openers on every line, each closed", text: '"a"b,c\n'.repeat(SIZE / 7) },
  { name: "a million separators on one line", text: ",".repeat(1_000_000), code: "too_many_columns" },
  { name: "separators on many lines", text: `${",".repeat(999)}\n`.repeat(SIZE / 1000) },
  { name: "one huge cell", text: "a".repeat(SIZE), code: "cell_too_large" },
  { name: "one huge quoted cell", text: `"${"a".repeat(SIZE)}"`, code: "cell_too_large" },
  { name: "deep quote escaping", text: `"${'""'.repeat(15_000)}"\n`.repeat(10) },
  { name: "one wide row then many one-cell rows", text: `${",".repeat(999)}\n${"1\n".repeat(200_000)}`, code: "too_many_cells" },
  { name: "only quotes", text: '"'.repeat(SIZE) },
  { name: "only line breaks", text: "\r\n".repeat(SIZE / 2), code: "empty_table" },
  { name: "long digit runs in every cell", text: `a,b\n${`${"1".repeat(60)},${"9,".repeat(30)}\n`.repeat(2_000)}` },
  { name: "many short rows of numbers and dates", text: `n,d\n${"1.5,2024-01-02\n".repeat(SIZE / 15)}` },
  { name: "near-numbers that fail late", text: `n\n${`${"1,234".repeat(12)}x\n`.repeat(SIZE / 62)}` },
];

describe("worst-case CSV", () => {
  for (const { name, text, code } of cases) {
    it(`handles ${name} within budget`, () => {
      const { ms, error } = timed(() => readCsv(text));
      if (code) {
        expect(error).toBeInstanceOf(ChartError);
        expect((error as ChartError).code).toBe(code);
      } else if (error !== undefined) {
        expect(error).toBeInstanceOf(ChartError);
      }
      expect(ms).toBeLessThan(timeBudgetMs());
    });
  }
});
