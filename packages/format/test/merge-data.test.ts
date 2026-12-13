import { describe, expect, test } from "vitest";
import { fromMarkdown as parseMdast } from "mdast-util-from-markdown";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import { readFileSync } from "node:fs";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { mergeData } from "../src/markdown/merge-data.ts";
import { seeded } from "./random.ts";

const parse = (markdown: string, merging: boolean) =>
  parseMdast(markdown, {
    extensions: [gfmStrikethrough(), gfmTable(), gfmTaskListItem(), ...(merging ? [mergeData] : [])],
    mdastExtensions: [gfmStrikethroughFromMarkdown(), gfmTableFromMarkdown(), gfmTaskListItemFromMarkdown()],
  });

describe("mergeData", () => {
  test("micromark reads the same tree with it as without it, positions included", () => {
    const pieces = ["a", "b ", " ", "!", "&", "&amp;", "&#", "*", "**", "_", "~", "~~", "[", "]", "](u)", "(", ")", "<", ">", "<a>", "<!--", "-->", "`", "\\", "\\*", "\\\n", "\n", "\n\n", "  \n", "[r]: /u \"t\\!&a\"\n", "- ", "> ", "| a |\n|---|\n", "[ ] ", "#", "http://x", "<http://x>"];
    const random = seeded(11);
    for (let run = 0; run < propertyRuns(); run++) {
      const markdown = Array.from({ length: 1 + Math.floor(random() * 60) }, () => pieces[Math.floor(random() * pieces.length)]).join("");
      expect(parse(markdown, true), markdown).toEqual(parse(markdown, false));
    }
    const everything = readFileSync(new URL("./fixtures/everything.md", import.meta.url), "utf8");
    expect(parse(everything, true)).toEqual(parse(everything, false));
  });
});
