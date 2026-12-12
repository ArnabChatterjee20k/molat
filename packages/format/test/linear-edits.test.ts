import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { fromMarkdown as parseMdast } from "mdast-util-from-markdown";
import { EditMap } from "micromark-util-edit-map";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { consumeInPlace, micromarkConsume } from "../src/markdown/linear-edits.ts";
import { fromMarkdown, toMarkdown } from "../src/index.ts";
import { schema } from "./schema.ts";
import { randomDoc, seeded } from "./random.ts";

describe("EditMap.consume in place", () => {
  test("is installed on micromark's EditMap when a reader runs", () => {
    fromMarkdown("a", schema);
    expect(EditMap.prototype.consume).toBe(consumeInPlace);
  });

  test("gives the same events as micromark's own consume, for random edits", () => {
    const random = seeded(7);
    const int = (n: number) => Math.floor(random() * n);
    for (let run = 0; run < propertyRuns(); run++) {
      const length = int(40);
      const events = Array.from({ length }, (_, i) => `e${i}`);
      // Like micromark's own edits: removed ranges never reach into another edit's index.
      const ats = [...new Set(Array.from({ length: int(6) }, () => int(length + 1)))].sort((a, b) => a - b);
      const edits: [at: number, remove: number, add: string[], before: boolean][] = ats.flatMap((at, e) => {
        const room = (ats[e + 1] ?? length) - at;
        const add = () => Array.from({ length: int(3) }, (_, k) => `n${e}.${k}.${int(100)}`);
        const edit = (): [number, number, string[], boolean] => [at, int(Math.min(3, room) + 1), add(), random() < 0.3];
        // Sometimes two edits at one index, which EditMap merges; only one of them removes.
        return random() < 0.3 ? [edit(), [at, 0, add(), random() < 0.5]] : [edit()];
      });
      const apply = (consume: (this: EditMap, events: unknown[]) => void): unknown[] => {
        const map = new EditMap();
        for (const [at, remove, add, before] of edits) (before ? map.addBefore : map.add).call(map, at, remove, [...add] as never);
        const copy: unknown[] = [...events];
        consume.call(map, copy);
        return copy;
      };
      expect(apply(consumeInPlace)).toEqual(apply(micromarkConsume));
    }
  });

  test("micromark parses the same trees with either consume", () => {
    const inputs = [
      readFileSync(new URL("./fixtures/everything.md", import.meta.url), "utf8"),
      "a\n=\n\nb\n---\n- - x\n  - y\n> > z\nlazy\n\n1. a\n   1) b\n\n[r]: /u\n\n[r] *x _y_* ~~s~~\n\n| a |\n|---|\n| *b* |\n",
      ...Array.from({ length: 20 }, (_, i) => toMarkdown(randomDoc(seeded(i)), { ids: true })),
    ];
    const parseWith = (consume: (this: EditMap, events: unknown[]) => void, markdown: string) => {
      EditMap.prototype.consume = consume as never;
      try {
        return parseMdast(markdown);
      } finally {
        EditMap.prototype.consume = consumeInPlace as never;
      }
    };
    for (const markdown of inputs) expect(parseWith(consumeInPlace, markdown)).toEqual(parseWith(micromarkConsume, markdown));
  });
});
