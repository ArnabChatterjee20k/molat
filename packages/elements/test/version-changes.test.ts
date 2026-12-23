import { defaultSchemaSpec, type Block, type Doc } from "@molat/engine";
import { fromMarkdown } from "@molat/format";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { MAX_LISTED_CHANGES, versionChanges, type VersionChange } from "../src/version-changes.ts";

const para = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const item = (id: string, text: string): Block => ({ id, type: "list_item", children: [para(`${id}p`, text)] });
const list = (id: string, ...children: Block[]): Block => ({ id, type: "bullet_list", children });
const doc = (...blocks: Block[]): Doc => ({ blocks });

/** Each change on one line: kind, before[-removed-]{+added+}after. */
const lines = (older: Doc | null, newer: Doc | null): string[] =>
  versionChanges(older, newer)!.changes.map(({ kind, before, removed, added, after }: VersionChange) => `${kind}: ${before}${removed && `[-${removed}-]`}${added && `{+${added}+}`}${after}`);

const base = doc(para("a", "alpha"), para("b", "The price is ten euros a month"), para("c", "gamma"));

describe("versionChanges", () => {
  test("lists changed, added and removed blocks in the document's order, and nothing for the rest", () => {
    expect(lines(base, base)).toEqual([]);
    expect(lines(base, doc(para("n", "new"), para("a", "alpha"), para("b", "The price is twelve euros a month")))).toEqual([
      "added: {+new+}",
      "changed: The price is [-ten-]{+twelve+} euros a month",
      "removed: [-gamma-]",
    ]);
  });

  test("shows whole words, and only some of the text around them", () => {
    const words = (middle: string): Doc => doc(para("a", `${"before ".repeat(20)}${middle}${" after".repeat(20)}`));
    const [change] = versionChanges(words("walking"), words("walked"))!.changes;
    expect(change).toMatchObject({ removed: "walking", added: "walked" });
    expect(change!.before.length).toBeLessThan(45);
    expect(change!.before).toMatch(/^….*before $/);
    expect(change!.after).toMatch(/^ after.*…$/);
    expect(lines(doc(para("a", "one two")), doc(para("a", "one two three")))).toEqual(["changed: one two{+ three+}"]);
    expect(lines(doc(para("a", "one two three")), doc(para("a", "two three")))).toEqual(["changed: [-one -]two three"]);
  });

  test("a moved block is one change, also with blocks inside it, and an edited one says what changed", () => {
    const [a, b, c] = base.blocks as [Block, Block, Block];
    expect(lines(base, doc(c, a, b))).toEqual(["moved: gamma"]);
    const items = list("l", item("i1", "one"), item("i2", "two"));
    expect(lines(doc(items, a, b, c), doc(a, b, c, items))).toEqual(["moved: one two"]);
    expect(lines(doc(items), doc(list("l", item("i2", "two"), item("i1", "one"))))).toHaveLength(1);
    expect(lines(base, doc(para("c", "gamma ray"), a, b))).toEqual(["changed: gamma{+ ray+}"]);
  });

  test("an item moved to another list is moved, and a new list is listed once with the text inside it", () => {
    const two = doc(list("l", item("i1", "one"), item("i2", "two")), list("m", item("i3", "three")));
    expect(lines(two, doc(list("l", item("i1", "one")), list("m", item("i2", "two"), item("i3", "three"))))).toEqual(["moved: two"]);
    expect(lines(base, doc(...base.blocks, list("l", item("i1", "one"), item("i2", "two"))))).toEqual(["added: {+one two+}"]);
  });

  test("a block with other marks or settings and the same text is formatted", () => {
    const bold = doc({ ...base.blocks[0]!, content: [{ text: "alpha", marks: [{ type: "bold" }] }] }, { ...base.blocks[1]!, type: "heading", attrs: { level: 2 } }, base.blocks[2]!);
    expect(versionChanges(base, bold)!.changes.map(({ kind, blockType, before }) => [kind, blockType, before])).toEqual([
      ["formatted", "Text", "alpha"],
      ["formatted", "Heading 2", "The price is ten euros a month"],
    ]);
  });

  test("the save that adds ids to a file shows only the edit", () => {
    const read = (markdown: string): Doc => {
      const result = fromMarkdown(markdown, defaultSchemaSpec);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    };
    expect(lines(read("# Title\n\nSame\n\n- one\n- two\n"), read("# Title\n\nSame\n\n- one\n- two\n\nNew\n"))).toEqual(["added: {+New+}"]);
  });

  test("text cut and pasted into another list or a quote is moved, though it got a new id", () => {
    const was = doc(list("l", item("i1", "apples"), item("i2", "pears")), para("d", "Done"), list("m", item("i3", "bread")));
    expect(lines(was, doc(list("l", item("i1", "apples")), para("d", "Done"), list("m", item("i3", "bread"), item("n", "pears"))))).toEqual(["moved: pears"]);
    const quote = (...children: Block[]): Block => ({ id: "q", type: "blockquote", children });
    expect(lines(doc(para("a", "alpha"), quote(para("b", "beta"))), doc(quote(para("b", "beta"), para("n", "alpha"))))).toEqual(["moved: alpha"]);
  });

  test("an indented item and wrapped paragraphs are named", () => {
    const [i1, i2] = [item("i1", "one"), item("i2", "two")];
    const indented = doc(list("l", { ...i1, children: [...i1.children!, list("n", i2)] }));
    expect(lines(doc(list("l", i1, i2)), indented)).toEqual(["added: two"]);
    expect(lines(indented, doc(list("l", i1, i2)))).toEqual(["moved: two"]);
    expect(lines(base, doc({ id: "l", type: "bullet_list", children: base.blocks.map((block) => ({ id: `i${block.id}`, type: "list_item", children: [block] })) }))).toEqual(["added: alpha The price is ten euros a month gamma"]);
    expect(lines(doc(list("l", i1)), doc(list("l", { ...i1, children: [...i1.children!, list("n", item("new", "three"))] })))).toEqual(["added: {+three+}"]);
  });

  test("an item moved between two lists that changed places is listed too", () => {
    const [l, m] = [list("l", item("i1", "one"), item("i2", "two")), list("m", item("i3", "three"))];
    const now = doc(list("m", item("i3", "three"), item("i2", "two")), list("l", item("i1", "one")));
    expect(lines(doc(l, m), now)).toEqual(["moved: three two", "moved: two"]);
  });

  describe("in a file without ids", () => {
    const read = (markdown: string): Doc => {
      const result = fromMarkdown(markdown, defaultSchemaSpec);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    };
    /** As a reader that numbers equal blocks gives them: the ids shift when one of them goes. */
    const readNumbered = (markdown: string): Doc => {
      const seen = new Map<string, number>();
      const first = (block: Block): unknown => (block.children?.[0] ? first(block.children[0]) : (block.content ?? null));
      const number = (blocks: readonly Block[]): Block[] =>
        blocks.map((block) => {
          const name = JSON.stringify([block.type, first(block)]);
          seen.set(name, (seen.get(name) ?? 0) + 1);
          return { ...block, id: `${name}${seen.get(name)}`, ...(block.children ? { children: number(block.children) } : {}) };
        });
      return { blocks: number(read(markdown).blocks) };
    };
    const kinds = (older: Doc, newer: Doc): string[] => versionChanges(older, newer)!.changes.map(({ kind, blockType, removed }) => `${kind} ${blockType}${removed && `: ${removed}`}`);

    test.each([["new ids on each read", read], ["numbered ids", readNumbered]])("one of several equal lines removed is one change (%s)", (_name, readFile) => {
      expect(kinds(readFile("---\n\nA\n\n---\n\nB\n\n---\n\nC\n\n---\n\nD\n"), readFile("A\n\n---\n\nB\n\n---\n\nC\n\n---\n\nD\n"))).toEqual(["removed Divider"]);
      expect(kinds(readFile("# One\n\nTodo\n\n# Two\n\nTodo\n\n# Three\n\nTodo\n"), readFile("# One\n\n# Two\n\nTodo\n\n# Three\n\nTodo\n"))).toEqual(["removed Text: Todo"]);
      const table = "| a | b |\n| - | - |\n| 1 | 2 |\n";
      expect(kinds(readFile(`---\n\nA\n\n---\n\n${table}\n---\n`), readFile(`A\n\n---\n\n${table}\n---\n`))).toEqual(["removed Divider"]);
      expect(kinds(readFile("- one\n- two\n- three\n"), readFile("- one\n- three\n"))).toEqual(["removed List item: two"]);
    });

    test("removing any one line of many, some of them equal, is one change", () => {
      const texts = Array.from({ length: 20 }, (_, n) => ["Same", "---", "# Head", `Line ${n}`, "- item"][(n * 7) % 5]!);
      for (const readFile of [read, readNumbered]) {
        for (let gone = 0; gone < texts.length; gone++) {
          const now = texts.filter((_, n) => n !== gone);
          expect(kinds(readFile(texts.join("\n\n")), readFile(now.join("\n\n"))), `without line ${gone}`).toHaveLength(1);
        }
      }
    });
  });

  test("a first version is all added, and a deleted one all removed", () => {
    expect(lines(null, doc(para("a", "alpha")))).toEqual(["added: {+alpha+}"]);
    expect(lines(doc(para("a", "alpha")), null)).toEqual(["removed: [-alpha-]"]);
  });

  test("lists at most 50 changes and says how many there are", () => {
    const many = doc(...Array.from({ length: 200 }, (_, n) => para(`p${n}`, `text ${n}`)));
    const { changes, total } = versionChanges(null, many)!;
    expect(changes).toHaveLength(MAX_LISTED_CHANGES);
    expect(total).toBe(200);
  });

  test("a long text is cut without splitting a character", () => {
    const [change] = versionChanges(null, doc(para("a", "😀".repeat(5_000))))!.changes;
    expect(change!.added).toMatch(/^(?:😀){100}…$/u);
  });
});

describe("large and hostile documents", () => {
  function within(run: () => unknown): void {
    run();
    expect(timeFastest(run).ms).toBeLessThan(timeBudgetMs());
  }

  test("a document written in reverse, with every block edited", () => {
    const make = (text: string): Block[] => Array.from({ length: 5_000 }, (_, n) => para(`p${n}`, `${text} ${n}`));
    const [older, newer] = [doc(...make("old")), doc(...make("new").reverse())];
    within(() => expect(versionChanges(older, newer)!.total).toBe(5_000));
  });

  test("equal blocks without a matching id", () => {
    const make = (prefix: string): Doc => doc(...Array.from({ length: 8_000 }, (_, n) => para(`${prefix}${n}`, "same")));
    const [older, newer] = [make("x"), make("y")];
    within(() => expect(versionChanges(older, newer)!.total).toBe(0));
  });

  test("many equal siblings with others between them", () => {
    const make = (prefix: string, from: number): Doc => doc(...Array.from({ length: 6_000 }, (_, n) => para(`${prefix}${n}`, n % 2 ? "same" : `line ${(n + from) % 6_000}`)));
    for (const [older, newer] of [[make("x", 0), make("y", 100)], [make("x", 0), make("x", 100)]] as const) within(() => expect(versionChanges(older, newer)).not.toBeNull());
    const small = (prefix: string, from: number): Doc => doc(...make(prefix, from).blocks.slice(0, 1_900));
    const [older, newer] = [small("x", 0), small("y", 100)];
    within(() => expect(versionChanges(older, newer)).not.toBeNull());
  });

  test("many lists that share an item", () => {
    const make = (prefix: string): Doc => doc(...Array.from({ length: 3_000 }, (_, n) => list(`${prefix}${n}`, item(`${prefix}${n}a`, "same"), item(`${prefix}${n}b`, `${prefix} ${n}`))));
    const [older, newer] = [make("x"), make("y")];
    within(() => expect(versionChanges(older, newer)).not.toBeNull());
  });

  test("one long word with a change at its end", () => {
    const [older, newer] = [doc(para("a", `${"x".repeat(250_000)}a`)), doc(para("a", `${"x".repeat(250_000)}b`))];
    within(() => expect(versionChanges(older, newer)!.total).toBe(1));
  });

  test("nesting past the depth limit isn't compared", () => {
    let deep = para("leaf", "x");
    for (let level = 0; level < 20_000; level++) deep = { id: `n${level}`, type: "blockquote", children: [deep] };
    within(() => expect(versionChanges(doc(deep), doc(deep))).toBeNull());
  });
});
