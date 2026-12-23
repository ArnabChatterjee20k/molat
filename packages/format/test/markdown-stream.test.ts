import { afterEach, describe, expect, test } from "vitest";
import { defaultSchemaSpec, validateDoc as validateAgainstSchema, defaultSchema } from "@molat/engine";
import type { Block } from "@molat/engine";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createMarkdownStreamReader, fromMarkdown } from "../src/index.ts";
import { sampleAnswer } from "./stream-sample.ts";

afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

const spec = defaultSchemaSpec;

/** Blocks with their ids left out, since a stream makes its own. */
function withoutIds(blocks: readonly Block[]): unknown[] {
  return blocks.map((block) => {
    const { id: _id, children, attrs, ...rest } = block;
    // A cell's column is the id of a column, so it goes with the ids.
    const { column: _column, ...otherAttrs } = attrs ?? {};
    const kept = Object.keys(otherAttrs).length ? { attrs: otherAttrs } : {};
    return children ? { ...rest, ...kept, children: withoutIds(children) } : { ...rest, ...kept };
  });
}

function readInPieces(pieces: readonly string[]): { blocks: Block[]; error: string | null } {
  const reader = createMarkdownStreamReader(spec);
  const blocks: Block[] = [];
  for (const piece of [...pieces, null]) {
    const result = piece === null ? reader.finish() : reader.push(piece);
    if (!result.ok) return { blocks, error: result.error.code };
    blocks.push(...result.value);
    // Whatever has been returned so far is a valid document.
    // An empty document is not valid, but nothing has been returned yet.
    const valid = blocks.length === 0 ? null : validateAgainstSchema({ blocks }, defaultSchema);
    if (valid && !valid.ok) throw new Error(`invalid after a piece: ${valid.error.message}`);
  }
  return { blocks, error: null };
}

describe("createMarkdownStreamReader", () => {
  const whole = fromMarkdown(sampleAnswer, spec);
  if (!whole.ok) throw new Error(whole.error.message);
  const expected = withoutIds(whole.value.blocks);

  test("the sample has a table, nested lists and a code block", () => {
    const types = whole.value.blocks.map((block) => block.type);
    expect(types).toEqual(expect.arrayContaining(["heading", "bullet_list", "ordered_list", "table", "code_block", "blockquote"]));
  });

  test("split in two at every position, it returns the same blocks as reading the whole text", () => {
    for (let at = 0; at <= sampleAnswer.length; at++) {
      const { blocks, error } = readInPieces([sampleAnswer.slice(0, at), sampleAnswer.slice(at)]);
      expect(error).toBeNull();
      expect(withoutIds(blocks)).toEqual(expected);
    }
  });

  describe("units that hold blank lines", () => {
    const answer = [
      "Intro.",
      "",
      "<!-- block:callout -->",
      "First inside",
      "",
      "Second inside",
      "<!-- /block:callout -->",
      "",
      "<!--",
      "a comment",
      "",
      "with a blank line",
      "-->",
      "",
      "Middle.",
      "",
      "```js",
      "code",
      "    ```",
      "",
      "more code",
      "```",
      "",
      "Done.",
      "",
    ].join("\n");
    const whole = fromMarkdown(answer, spec);
    if (!whole.ok) throw new Error(whole.error.message);

    test("split in two at every position, it returns the same blocks as reading the whole text", () => {
      for (let at = 0; at <= answer.length; at++) {
        const { blocks, error } = readInPieces([answer.slice(0, at), answer.slice(at)]);
        expect(error).toBeNull();
        expect(withoutIds(blocks)).toEqual(withoutIds(whole.value.blocks));
      }
    });

    test("a fallback block stays one unit across its blank line, and is returned at its closer", () => {
      const reader = createMarkdownStreamReader(spec);
      const open = reader.push("<!-- block:callout -->\nFirst\n\nSecond\n");
      expect(open.ok && open.value).toEqual([]);
      const closed = reader.push("<!-- /block:callout -->\n\n");
      expect(closed.ok && closed.value.map((block) => block.type)).toEqual(["callout"]);
      expect(closed.ok && closed.value[0]!.children).toHaveLength(2);
    });

    test("a comment with a blank line inside waits for its end", () => {
      const reader = createMarkdownStreamReader(spec);
      const open = reader.push("<!--\none\n\ntwo\n\nAfter?\n\n");
      expect(open.ok && open.value).toEqual([]);
      expect(reader.pending).toContain("After?");
      const closed = reader.push("-->\n\nNext\n\n");
      expect(closed.ok && closed.value.map((block) => block.type)).toEqual(expect.arrayContaining(["paragraph"]));
    });

    test("a top-level fence is not closed by a line indented four spaces", () => {
      const reader = createMarkdownStreamReader(spec);
      const notClosed = reader.push("```\ncode\n    ```\n\n");
      expect(notClosed.ok && notClosed.value).toEqual([]);
      const closed = reader.push("```\n");
      expect(closed.ok && closed.value.map((block) => block.type)).toEqual(["code_block"]);
    });
  });

  test("one character at a time, it returns the same blocks", () => {
    const { blocks, error } = readInPieces([...sampleAnswer]);
    expect(error).toBeNull();
    expect(withoutIds(blocks)).toEqual(expected);
  });

  test("a paragraph is returned at its blank line, not before", () => {
    const reader = createMarkdownStreamReader(spec);
    const first = reader.push("Hello wor");
    expect(first.ok && first.value).toEqual([]);
    expect(reader.pending).toBe("Hello wor");
    const second = reader.push("ld\n");
    expect(second.ok && second.value).toEqual([]);
    const third = reader.push("\nNext");
    expect(third.ok && third.value.map((block) => block.type)).toEqual(["paragraph"]);
    expect(reader.pending).toBe("Next");
  });

  test("a code fence is returned only once closed, blank lines inside included", () => {
    const reader = createMarkdownStreamReader(spec);
    for (const piece of ["```js\n", "one\n", "\n", "two\n", "``"]) {
      const result = reader.push(piece);
      expect(result.ok && result.value).toEqual([]);
    }
    expect(reader.pending).toBe("```js\none\n\ntwo\n``");
    const closed = reader.push("`\n");
    expect(closed.ok && closed.value.map((block) => block.type)).toEqual(["code_block"]);
    expect(reader.pending).toBe("");
  });

  test("a table is returned only after its last row", () => {
    const reader = createMarkdownStreamReader(spec);
    for (const piece of ["| a | b |\n", "| - | - |\n", "| 1 | 2 |\n"]) {
      const result = reader.push(piece);
      expect(result.ok && result.value).toEqual([]);
    }
    const done = reader.push("\n");
    expect(done.ok && done.value.map((block) => block.type)).toEqual(["table"]);
  });

  test("a list is returned when the next block starts, and a loose list stays one list", () => {
    const reader = createMarkdownStreamReader(spec);
    for (const piece of ["- a\n", "\n", "- b\n", "\n"]) {
      const result = reader.push(piece);
      expect(result.ok && result.value).toEqual([]);
    }
    const next = reader.push("After\n");
    expect(next.ok && next.value.map((block) => block.type)).toEqual(["bullet_list"]);
    const list = next.ok ? next.value[0]! : undefined;
    expect(list?.children).toHaveLength(2);
  });

  test("finish closes an unclosed fence and returns the last block", () => {
    const reader = createMarkdownStreamReader(spec);
    reader.push("```\ncode");
    const done = reader.finish();
    expect(done.ok && done.value.map((block) => block.type)).toEqual(["code_block"]);
    expect(reader.pending).toBe("");
    const after = reader.push("more");
    expect(!after.ok && after.error.code).toBe("stream_finished");
  });

  test("every block gets a fresh id, never one that is taken", () => {
    const taken = new Set<string>();
    const reader = createMarkdownStreamReader(spec, { isIdTaken: (id) => taken.has(id) });
    const result = reader.push("one\n\ntwo\n\n");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(new Set(result.value.map((block) => block.id)).size).toBe(2);
  });

  test("comment and suggestion marks in the text are dropped, the text stays", () => {
    const reader = createMarkdownStreamReader(spec);
    const text =
      `a <span data-mark="insertion" data-attrs='{"suggestion":"s1","author":{"kind":"user","id":"u"}}'>new</span>` +
      ` and <span data-mark="comment" data-attrs='{"thread":"t1"}'>noted</span>\n\n`;
    const result = reader.push(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const json = JSON.stringify(result.value);
    expect(json).not.toContain('"insertion"');
    expect(json).not.toContain('"comment"');
    expect(json).toContain("new");
    expect(json).toContain("noted");
  });

  test("past the block limit it fails with stream_too_long", () => {
    const reader = createMarkdownStreamReader(spec, { maxBlocks: 3 });
    const result = reader.push("a\n\nb\n\nc\n\nd\n\n");
    expect(!result.ok && result.error.code).toBe("stream_too_long");
    const again = reader.push("e");
    expect(!again.ok && again.error.code).toBe("stream_too_long");
  });
});

describe("createMarkdownStreamReader on hostile input", () => {
  const budget = timeBudgetMs();

  /** Pushes `text` in pieces of `size`; returns the code it failed with, or null. Runs once to warm up, then times the fastest of three runs. */
  function timedFailure(text: string, size: number, maxBlocks?: number): { code: string | null; ms: number } {
    const run = (): string | null => {
      const reader = createMarkdownStreamReader(spec, maxBlocks === undefined ? {} : { maxBlocks });
      for (let from = 0; from < text.length; from += size) {
        const result = reader.push(text.slice(from, from + size));
        if (!result.ok) return result.error.code;
      }
      const end = reader.finish();
      return end.ok ? null : end.error.code;
    };
    run();
    const { ms, value: code } = timeFastest(run);
    return { code, ms };
  }

  test("an unclosed code fence of 500 KB fails with stream_too_large within budget", () => {
    const { code, ms } = timedFailure("```\n" + "x\n".repeat(250_000), 1024);
    expect(code).toBe("stream_too_large");
    expect(ms).toBeLessThan(budget);
  });

  test("a table that never ends, 500 KB, fails with stream_too_large within budget", () => {
    const { code, ms } = timedFailure("| a | b |\n| - | - |\n" + "| 1 | 2 |\n".repeat(50_000), 4096);
    expect(code).toBe("stream_too_large");
    expect(ms).toBeLessThan(budget);
  });

  test("a list that never ends, 500 KB with blank lines, fails with stream_too_large within budget", () => {
    const { code, ms } = timedFailure("- item\n\n".repeat(62_500), 4096);
    expect(code).toBe("stream_too_large");
    expect(ms).toBeLessThan(budget);
  });

  test.each([
    ["unclosed fallback openers", "<!-- block:callout -->\n".repeat(22_000)],
    ["an unclosed comment", "<!--\n" + "a line\n".repeat(72_000)],
    ["openers and whole comments in turn", "<!-- block:callout -->\n<!--x-->\n".repeat(16_000)],
    ["a list that code opens and closes in", "- ```\n  x\n  ```\n\n".repeat(28_000)],
    ["indented code with blank lines", "    a\n\n".repeat(72_000)],
    ["lines under 95 nested list items", "- ".repeat(95) + "a\n\n" + (" ".repeat(190) + "b\n\n").repeat(2_600)],
  ])("%s, 500 KB, fails with stream_too_large within budget", (_name, text) => {
    const { code, ms } = timedFailure(text, 1024);
    expect(code).toBe("stream_too_large");
    expect(ms).toBeLessThan(budget);
  });

  test("one 500 KB line of unmatched delimiters, sent one character at a time, fails within budget", () => {
    const { code, ms } = timedFailure("*_[<!--`~".repeat(55_000), 1);
    expect(code).toBe("stream_too_large");
    expect(ms).toBeLessThan(budget);
  });

  test("500 KB of one-letter paragraphs fails with stream_too_long within budget", () => {
    const { code, ms } = timedFailure("a\n\n".repeat(166_000), 8192, 1_000);
    expect(code).toBe("stream_too_long");
    expect(ms).toBeLessThan(budget);
  });

  test("75 KB of short paragraphs with unmatched delimiters is read within budget", () => {
    const { code, ms } = timedFailure("a *b _c [d <!-- ![x](y *z _w ` ~~\n\n".repeat(2_000), 4096);
    expect(code).toBeNull();
    expect(ms).toBeLessThan(budget);
  });

  test("deeply nested quotes fail with the reader's error, not a throw", () => {
    const reader = createMarkdownStreamReader(spec);
    expect(reader.push("> ".repeat(2_000) + "x\n\n").ok).toBe(true);
    const end = reader.finish();
    expect(end.ok || typeof end.error.code === "string").toBe(true);
  });
});

describe("createMarkdownStreamReader with comments and suggestions", () => {
  const answer = [
    "Intro {++new++}{>>s:s1 a:user:ann<<} and {--old--}{>>s:s1 a:agent:claude m:m1 r:r1<<} text.",
    "",
    "- item **{==bold==}{>>t:t1<<}** and {++open",
    "- second {++a **b** c++}{>>s:s2 a:{\"kind\":\"user\",\"id\":\"Ann Lee\"}<<}",
    "",
    "| A | B |",
    "| --- | --- |",
    "| {++c++}{>>s:s3 a:user:ann<<} | {==d==}{>>t:t2<<} |",
    "",
    "> quote {==q++}{>>t:t3<<} \\{>>t:t1<<}",
    "",
    "`{==code==}{>>t:t1<<}`",
    "",
    "```",
    "{++fenced++}{>>s:s1 a:user:ann<<}",
    "```",
    "",
    "End {++a",
    "",
    "b++}{>>s:s1 a:user:ann<<}",
    "",
  ].join("\n");
  const whole = fromMarkdown(answer, spec);
  if (!whole.ok) throw new Error(whole.error.message);

  test("the spans read as their text, the marks are dropped, as in fromMarkdown", () => {
    const text = JSON.stringify(whole.value.blocks);
    expect(text).toContain("Intro new and old text.");
    expect(text).not.toMatch(/suggestion|thread|author/);
  });

  test("split in two at every position, it returns the same blocks as reading the whole text", () => {
    for (let at = 0; at <= answer.length; at++) {
      const { blocks, error } = readInPieces([answer.slice(0, at), answer.slice(at)]);
      expect(error).toBeNull();
      expect(withoutIds(blocks)).toEqual(withoutIds(whole.value.blocks));
    }
  });

  test("one character at a time, it returns the same blocks", () => {
    const { blocks, error } = readInPieces([...answer]);
    expect(error).toBeNull();
    expect(withoutIds(blocks)).toEqual(withoutIds(whole.value.blocks));
  });
});
