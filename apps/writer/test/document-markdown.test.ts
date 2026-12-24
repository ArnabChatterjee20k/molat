import { expect, it } from "vitest";
import type { Doc, Inline } from "@molat/engine";
import { documentMarkdown, markdownFileName } from "../src/document-markdown.ts";

const author = { kind: "agent", id: "molat-writer" };
const titled = (title: string): Doc => ({ blocks: [{ id: "t", type: "heading", attrs: { level: 1 }, content: title ? [{ text: title }] : [] }] });

it("leaves out what nobody has accepted yet, and says so", () => {
  const suggested = (type: string, suggestion: string): Inline["marks"] => [{ type, attrs: { suggestion, author } }];
  const doc: Doc = {
    blocks: [
      { id: "p", type: "paragraph", content: [{ text: "Keep " }, { text: "old", marks: suggested("deletion", "s1") }, { text: "new", marks: suggested("insertion", "s1") }] },
      { id: "q", type: "paragraph", content: [{ text: "Added" }], suggestion: { kind: "insert", suggestion: "s2", author } as never },
    ],
  };
  const { markdown, note } = documentMarkdown(doc);
  expect(markdown.trim()).toBe("Keep old");
  expect(note).toContain("2 suggestions");
  expect(documentMarkdown(titled("Plan"))).toEqual({ markdown: "# Plan\n", note: "" });
});

it("names the file after the title, with nothing that means something in a path", () => {
  expect(markdownFileName(titled("Launch post: offline sync"))).toBe("launch-post-offline-sync.md");
  expect(markdownFileName(titled("../../etc/pass wd\u0000.exe"))).toBe("etc-pass-wd-exe.md");
  expect(markdownFileName(titled("Über 日本語"))).toBe("über-日本語.md");
  expect(markdownFileName(titled("…"))).toBe("document.md");
  expect(markdownFileName({ blocks: [] })).toBe("document.md");
  expect(markdownFileName(titled("word ".repeat(50))).length).toBeLessThanOrEqual(63);
});
