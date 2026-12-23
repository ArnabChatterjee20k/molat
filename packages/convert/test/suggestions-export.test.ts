// Pending suggestions of every kind in DOCX, ODT and PPTX (#541): "original" is the document before them, "accepted" the one after.
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { INSERTION_MARK } from "@molat/engine";
import type { Block, BlockSuggestion, Doc } from "@molat/engine";
import { plainDoc, suggestedEdits } from "../../../test-support/suggested-edits.ts";
import { exportDocx, exportOdt, exportPptx, importDocxWithReview } from "../src/index.ts";

const documentXml = async (file: Promise<Uint8Array>): Promise<string> => strFromU8(unzipSync(await file)["word/document.xml"]!);
const odtXml = async (file: Promise<Uint8Array>): Promise<string> => strFromU8(unzipSync(await file)["content.xml"]!);
const slides = async (file: Promise<Uint8Array>): Promise<string[]> =>
  Object.entries(unzipSync(await file)).filter(([path]) => path.startsWith("ppt/slides/slide")).map(([, bytes]) => strFromU8(bytes));

describe.each(suggestedEdits)("%s", (_name, suggested, direct) => {
  it("is left out by default", async () => {
    expect(await documentXml(exportDocx(suggested))).toBe(await documentXml(exportDocx(plainDoc)));
    expect(await odtXml(exportOdt(suggested))).toBe(await odtXml(exportOdt(plainDoc)));
    expect(await slides(exportPptx(suggested))).toEqual(await slides(exportPptx(plainDoc)));
  });

  it("is made with \"accepted\"", async () => {
    expect(await documentXml(exportDocx(suggested, { suggestionsAs: "accepted" }))).toBe(await documentXml(exportDocx(direct)));
    expect(await odtXml(exportOdt(suggested, { suggestions: "accepted" }))).toBe(await odtXml(exportOdt(direct)));
    expect(await slides(exportPptx(suggested, { suggestions: "accepted" }))).toEqual(await slides(exportPptx(direct)));
  });
});

it("keeps who suggested what in new and removed blocks with \"markup\"", async () => {
  const by = (id: string) => ({ kind: "user", id }) as const;
  const suggestion = (kind: "insert" | "remove", id: string, author: string): BlockSuggestion => ({ kind, suggestion: id, author: by(author) });
  const mark = (type: string, id: string, author: string) => ({ type, attrs: { suggestion: id, author: by(author) } });
  const p = (id: string, more: Partial<Block> = {}): Block => ({ id, type: "paragraph", content: [{ text: id }], ...more });
  const suggested: Doc = {
    blocks: [
      p("kept"),
      p("new", { suggestion: suggestion("insert", "s1", "ann") }),
      { id: "q", type: "blockquote", suggestion: suggestion("remove", "s2", "ben"), children: [p("gone"), p("both", { content: [{ text: "both", marks: [mark(INSERTION_MARK, "s3", "cy")] }] })] },
    ],
  };
  const back = await importDocxWithReview(await exportDocx(suggested, { suggestionsAs: "markup" }));
  const found: string[] = [];
  const visit = (block: Block): void => {
    const own = block.suggestion ? ` ${block.suggestion.kind} ${(block.suggestion.author as { id: string }).id}` : "";
    const text = (block.content ?? []).map((inline) => `${"text" in inline ? inline.text : ""}${(inline.marks ?? []).map(({ type, attrs }) => ` ${type} ${(attrs!.author as { id: string }).id}`).join("")}`).join("|");
    found.push(`${block.type}${own}: ${text}`);
    block.children?.forEach(visit);
  };
  back.doc.blocks.forEach(visit);
  expect(found).toEqual(["paragraph: kept", "paragraph insert ann: new", "blockquote remove ben: ", "paragraph: gone", `paragraph: both ${INSERTION_MARK} cy`]);
});
