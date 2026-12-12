import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, test } from "vitest";
import { fromMarkdown as parseMdast } from "mdast-util-from-markdown";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import { EditMap } from "micromark-util-edit-map";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { consumeInPlace, linearEditsUnavailable, micromarkConsume, withLinearEdits } from "../src/markdown/linear-edits.ts";
import { fromMarkdown, toMarkdown } from "../src/index.ts";
import { randomDoc, seeded } from "./random.ts";
import { schema } from "./schema.ts";

type Consume = (this: EditMap, events: unknown[]) => void;

/** Applies `edits` to a copy of `events` with `consume`. */
const applyEdits = (consume: Consume, events: readonly unknown[], edits: readonly [number, number, unknown[], boolean][]): unknown[] => {
  const map = new EditMap();
  for (const [at, remove, add, before] of edits) (before ? map.addBefore : map.add).call(map, at, remove, [...add] as never);
  const copy = [...events];
  consume.call(map, copy);
  return copy;
};

describe("EditMap.consume in place", () => {
  test("the private fields it relies on are there in the pinned version", () => {
    expect(linearEditsUnavailable).toBeUndefined();
  });

  test("is installed only while a reader parses, and restored after", () => {
    expect(withLinearEdits(() => EditMap.prototype.consume)).toBe(consumeInPlace);
    expect(EditMap.prototype.consume).toBe(micromarkConsume);
    fromMarkdown("a\n=\n", schema);
    expect(EditMap.prototype.consume).toBe(micromarkConsume);
    expect(() =>
      withLinearEdits(() => {
        throw new Error("parse failed");
      }),
    ).toThrow("parse failed");
    expect(EditMap.prototype.consume).toBe(micromarkConsume);
  });

  test("falls back to micromark's consume when EditMap's fields are not what it expects", () => {
    // `index` is not a Map here, so consumeInPlace must hand over to micromark's consume.
    const odd = { map: [[1, 1, ["X"]]], index: { clear() {} } } as unknown as EditMap;
    const events = ["a", "b", "c"];
    consumeInPlace.call(odd, events);
    expect(events).toEqual(["a", "X", "c"]);
  });

  test("overlapping edits give micromark's result", () => {
    const events = [..."abcdefgh"];
    const edits: [number, number, unknown[], boolean][] = [
      [2, 4, ["X"], false],
      [4, 1, ["Y"], false],
    ];
    expect(applyEdits(micromarkConsume, events, edits).join("")).toBe("abXYfgh");
    expect(applyEdits(consumeInPlace, events, edits).join("")).toBe("abXYfgh");
  });

  test("gives the same events as micromark's own consume for random edits, overlapping ones included", () => {
    const random = seeded(7);
    const int = (n: number) => Math.floor(random() * n);
    for (let run = 0; run < propertyRuns(); run++) {
      const length = int(40);
      const events = Array.from({ length }, (_, i) => `e${i}`);
      const edits = Array.from({ length: int(8) }, (_, e): [number, number, unknown[], boolean] => [
        // micromark's edit indexes always point into the list (consume would leave holes past its end).
        int(length + 1),
        int(6),
        Array.from({ length: int(3) }, (_, k) => `n${e}.${k}`),
        random() < 0.3,
      ]);
      expect(applyEdits(consumeInPlace, events, edits)).toEqual(applyEdits(micromarkConsume, events, edits));
    }
  });

  test("micromark and every extension the reader uses resolve the EditMap copy that is patched", () => {
    const own = realpathSync(createRequire(import.meta.url).resolve("micromark-util-edit-map"));
    // The packages that import EditMap (micromark's document and setext code); the GFM extensions
    // and mdast-util-from-markdown are checked to resolve those same packages.
    const resolveFrom = (from: string, name: string): string => realpathSync(createRequire(from).resolve(name));
    const here = import.meta.url;
    const micromark = resolveFrom(here, "micromark");
    const core = resolveFrom(here, "micromark-core-commonmark");
    for (const user of ["mdast-util-from-markdown", "micromark-extension-gfm-table", "micromark-extension-gfm-strikethrough", "micromark-extension-gfm-task-list-item"]) {
      const userEntry = resolveFrom(here, user);
      if (user === "mdast-util-from-markdown") expect(resolveFrom(userEntry, "micromark")).toBe(micromark);
      expect({ user, core: resolveFrom(userEntry, "micromark-core-commonmark") }).toEqual({ user, core });
    }
    for (const user of [micromark, core]) expect({ user, editMap: resolveFrom(user, "micromark-util-edit-map") }).toEqual({ user, editMap: own });
  });

  test("micromark parses the same trees with either consume, with the reader's extensions", () => {
    const inputs = [
      readFileSync(new URL("./fixtures/everything.md", import.meta.url), "utf8"),
      "a\n=\n\nb\n---\n- - x\n  - y\n> > z\nlazy\n\n1. a\n   1) b\n\n[r]: /u\n\n[r] *x _y_* ~~s~~\n\n| a |\n|---|\n| *b* |\n\n- [ ] t\n- [x] u\n",
      ...Array.from({ length: 20 }, (_, i) => toMarkdown(randomDoc(seeded(i)), { ids: true })),
    ];
    const options = {
      extensions: [gfmStrikethrough(), gfmTable(), gfmTaskListItem()],
      mdastExtensions: [gfmStrikethroughFromMarkdown(), gfmTableFromMarkdown(), gfmTaskListItemFromMarkdown()],
    };
    for (const markdown of inputs) expect(withLinearEdits(() => parseMdast(markdown, options))).toEqual(parseMdast(markdown, options));
  });
});
