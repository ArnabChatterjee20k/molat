import { expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { readCharacterReference, unescapeString } from "../src/markdown/character-references.ts";
import { namedReferenceList } from "./named-references.ts";

test("reads every name in the HTML standard's list as the characters listed for it", () => {
  const entries = namedReferenceList.split(",");
  expect(entries.length).toBe(2125);
  for (const entry of entries) {
    const [name, codes] = entry.split(":") as [string, string];
    const value = String.fromCodePoint(...codes.split(".").map((code) => parseInt(code, 36)));
    expect(readCharacterReference(`&${name};x`, 0), name).toEqual({ value, end: name.length + 2 });
  }
});

test("reads no name HTML doesn't have, nor an old one that only starts the name", () => {
  for (const text of ["&notit;", "&ampx;", "&nosuch;", "&constructor;", "&AMPS;", "&amp", "&copy", "&;", "&a b;"]) {
    expect(readCharacterReference(text, 0), text).toBeNull();
    expect(unescapeString(text)).toBe(text);
  }
  expect(unescapeString("&notin;&semi;&not;")).toBe("∉;¬");
});

test("many names, known or not, are read within budget", () => {
  for (const name of ["&amp;", "&nosuch;", "&CounterClockwiseContourIntegral;", "&notitatallanameinhtmlnope;"]) {
    const text = name.repeat(Math.ceil(300_000 / name.length));
    expect(timeFastest(() => unescapeString(text)).ms, name).toBeLessThan(timeBudgetMs());
  }
});
