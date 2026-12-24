import { expect, it } from "vitest";
import type { Doc, Inline } from "@molat/engine";
import { documentMarkdown, documentFileName } from "../src/document-markdown.ts";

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
  expect(documentFileName(titled("Launch post: offline sync"), "md")).toBe("launch-post-offline-sync.md");
  expect(documentFileName(titled("../../etc/pass wd\u0000.exe"), "md")).toBe("etc-pass-wd-exe.md");
  expect(documentFileName(titled("Über 日本語"), "md")).toBe("über-日本語.md");
  expect(documentFileName(titled("…"), "md")).toBe("document.md");
  expect(documentFileName(titled("Plan"), "docx")).toBe("plan.docx");
  expect(documentFileName({ blocks: [] }, "md")).toBe("document.md");
  expect(documentFileName(titled("word ".repeat(50)), "md").length).toBeLessThanOrEqual(63);
});
