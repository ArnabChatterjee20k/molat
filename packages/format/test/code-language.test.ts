import { defaultSchema } from "@molat/engine";
import { expect, test } from "vitest";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { code, doc, unwrap } from "./docs.ts";
import { countingIds } from "./schema.ts";

const spec = defaultSchema.spec;

test.each(["typescript", "C++", "c#", "objective-c", "made-up", undefined])("a code block's language %s comes back from Markdown and HTML as it was written", (language) => {
  const source = doc(code("a < b\n\n  // c", language));
  const written = { type: "code_block", text: "a < b\n\n  // c", language: language ?? null };
  const seen = ([block]: typeof source.blocks) => ({ type: block!.type, text: block!.content!.map((one) => ("text" in one ? one.text : "")).join(""), language: block!.attrs?.language ?? null });
  expect(seen(unwrap(fromMarkdown(toMarkdown(source), spec, { createId: countingIds() })).blocks)).toEqual(written);
  expect(seen(unwrap(fromHTML(toHTML(source), spec, { createId: countingIds() })).blocks)).toEqual(written);
});
