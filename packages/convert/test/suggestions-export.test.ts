// Pending suggestions of every kind in DOCX and PPTX (#541): "original" is the document before them, "accepted" the one after.
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { plainDoc, suggestedEdits } from "../../../test-support/suggested-edits.ts";
import { exportDocx, exportPptx } from "../src/index.ts";

const documentXml = async (file: Promise<Uint8Array>): Promise<string> => strFromU8(unzipSync(await file)["word/document.xml"]!);
const slides = async (file: Promise<Uint8Array>): Promise<string[]> =>
  Object.entries(unzipSync(await file)).filter(([path]) => path.startsWith("ppt/slides/slide")).map(([, bytes]) => strFromU8(bytes));

describe.each(suggestedEdits)("%s", (_name, suggested, direct) => {
  it("is left out by default", async () => {
    expect(await documentXml(exportDocx(suggested))).toBe(await documentXml(exportDocx(plainDoc)));
    expect(await slides(exportPptx(suggested))).toEqual(await slides(exportPptx(plainDoc)));
  });

  it("is made with \"accepted\"", async () => {
    expect(await documentXml(exportDocx(suggested, { suggestionsAs: "accepted" }))).toBe(await documentXml(exportDocx(direct)));
    expect(await slides(exportPptx(suggested, { suggestions: "accepted" }))).toEqual(await slides(exportPptx(direct)));
  });
});
