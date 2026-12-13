import { describe, expect, test } from "vitest";
import { fromMarkdown as parseMdast } from "mdast-util-from-markdown";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { cheapOpeners, escapeDenseDelimiters, mayBeDense, readBlocks } from "../src/markdown/dense.ts";
import { readMarkdownDrafts } from "../src/markdown/read.ts";
import { seeded } from "./random.ts";
import { schema } from "./schema.ts";

/** The mdast tree micromark reads, without positions (escapes shift them). */
const tree = (markdown: string): unknown =>
  JSON.parse(
    JSON.stringify(
      parseMdast(markdown, {
        extensions: [gfmStrikethrough(), gfmTable(), gfmTaskListItem()],
        mdastExtensions: [gfmStrikethroughFromMarkdown(), gfmTableFromMarkdown(), gfmTaskListItemFromMarkdown()],
      }),
      (key, value: unknown) => (key === "position" ? undefined : value),
    ),
  );

describe("escaping openers", () => {
  test("never changes what a document reads as", () => {
    const pieces = [
      "a", " ", "\n", "\n\n", "!", "[", "]", "[]", "[r]", "[R ]", "[x]", "](", "](u)", "](<u>)", "](<u", "]( <!-- ", "](\n<a ", "(", ")", "\"t\"",
      "<", ">", "<a", "<a b='c'>", "<a b=\"", "</a>", "</a", "<!--", "-->", "<!-->", "<?", "?>", "<!A", "<![CDATA[", "]]>", "<http://x>", "<a@b.c>",
      "`", "``", "\\", "\\[", "*", "_", "~", "&amp;", "- ", "> ", "    ", "- [ ] ", "| a |\n|---|\n| ", " |", "# ", "=\n", "[r]: /u\n", "[x]: <y>\n",
    ];
    const random = seeded(5);
    for (let run = 0; run < propertyRuns(); run++) {
      const markdown = Array.from({ length: 1 + Math.floor(random() * 50) }, () => pieces[Math.floor(random() * pieces.length)]).join("");
      expect(tree(escapeDenseDelimiters(markdown, true)), markdown).toEqual(tree(markdown));
    }
  });
});

describe("the quick check", () => {
  test.each([26, 100])("reads a line of %i nested blockquote markers in linear time", (markers) => {
    const lines = [`${"> ".repeat(markers)}x`, `${"> ".repeat(markers)}<!-- x`, `${">".repeat(markers)} x`];
    for (const line of lines) expect(mayBeDense(line)).toBe(false); // warm-up
    const { ms } = timeFastest(() => {
      for (const line of lines) mayBeDense(line);
    });
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  test("lets lines that are whole HTML comments through: they hold no paragraph text", () => {
    expect(mayBeDense("<!-- block:callout -->\n".repeat(20) + "x\n" + "<!-- /block:callout -->\n".repeat(20))).toBe(false);
    expect(mayBeDense("> <!-- a -->\n".repeat(20))).toBe(false);
  });

  test("still counts comments that open a paragraph's text, are indented four spaces, or don't close on their line", () => {
    expect(mayBeDense("a <!-- b -->\n".repeat(20))).toBe(true);
    expect(mayBeDense(`a\n${"    <!-- b -->\n".repeat(20)}`)).toBe(true);
    expect(mayBeDense("<!-- b\n".repeat(20))).toBe(true);
  });

  test("lets nothing through that holds a paragraph with more than cheapOpeners openers", () => {
    const pieces = ["a", " ", "\n", "\n\n", "<", "<a ", "<!--", "-->", "<!-- x -->\n", "<!-- x -->", "    ", "> ", "- ", "# ", "`", "<?", "\\", "=\n"];
    /** `<` in a paragraph's text that no backslash escapes, counted the way the quick check does. */
    const openers = (body: string): number => {
      let count = 0;
      for (let i = 0; i < body.length; i++) {
        if (body[i] === "\\") i++;
        else if (body[i] === "<") count++;
      }
      return count;
    };
    const random = seeded(7);
    for (let run = 0; run < propertyRuns(); run++) {
      const markdown = Array.from({ length: 1 + Math.floor(random() * 120) }, () => pieces[Math.floor(random() * pieces.length)]).join("");
      if (mayBeDense(markdown)) continue;
      for (const unit of readBlocks(markdown)) for (const { body } of unit) expect(openers(body), markdown).toBeLessThanOrEqual(cheapOpeners);
    }
  });
});

describe("setting inline tags aside", () => {
  test("never changes what a document reads as", () => {
    const tags = ["<b>", "</b>", "<i>", "</i>", "<u >", "</span>", `<span data-mark="comment" data-attrs='{"id":"c"}'>`, "<span data-atom=\"mention\">", "<br>", "<br/>", "<img src=x>", "<a\nb>", "<a b='c\nd'>", "<a\u00a0b>", "<http://x>", "<!-- b:x -->"];
    const pieces = [
      ...tags, ...tags, "a", " ", "  ", "\n", "\n\n", "*", "**", "_", "~~", "[", "]", "](u)", "](<u>)", "](x", ")", "![a", "\"t\"", "`", "\\", "&amp;",
      "&#983040;", "&#xF0001;", "\u2E2E", "\u{F0000}", "\u{F0002}", "- ", "> ", "# ", "=\n", "| a |\n|---|\n| ", " |", "    ",
    ];
    const random = seeded(7);
    for (let run = 0; run < propertyRuns(); run++) {
      const markdown = Array.from({ length: 20 + Math.floor(random() * 60) }, () => pieces[Math.floor(random() * pieces.length)]).join("");
      expect(readMarkdownDrafts(markdown, schema), markdown).toEqual(readMarkdownDrafts(markdown, schema, false));
    }
  });

  test("leaves tags in place when the document defines a link reference", () => {
    const markdown = `[a<b>]\n${"x<b>".repeat(20)}\n\n[a<b>]: /u\n`;
    expect(readMarkdownDrafts(markdown, schema)).toEqual(readMarkdownDrafts(markdown, schema, false));
  });
});
