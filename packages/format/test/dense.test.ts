import { describe, expect, test } from "vitest";
import { fromMarkdown as parseMdast } from "mdast-util-from-markdown";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { escapeDenseDelimiters } from "../src/markdown/dense.ts";
import { seeded } from "./random.ts";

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
