import fc from "fast-check";
import { expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { joinLines, leadingBlanks, trailingBlanks } from "../src/markdown/blanks.ts";

test("count and join blanks as the regexes they replace", () => {
  const texts = fc.array(fc.constantFrom(" ", "\t", "\n", "a", "\u00a0", "\r"), { maxLength: 24 }).map((parts) => parts.join(""));
  fc.assert(
    fc.property(texts, (text) => {
      expect(joinLines(text)).toBe(text.replace(/[ \t]*\n[ \t]*/g, " "));
      expect(trailingBlanks(text)).toBe(/[ \t]*$/.exec(text)![0].length);
      expect(leadingBlanks(text)).toBe(/^[ \t]*/.exec(text)![0].length);
    }),
    { numRuns: propertyRuns() },
  );
});
