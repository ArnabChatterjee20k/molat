// Pending suggestions of every kind in PDF pages and slides (#541): "original" is the document before them, "accepted" the one after.
import { describe, expect, it } from "vitest";
import { plainDoc, suggestedEdits } from "../../../test-support/suggested-edits.ts";
import { exportPdf, exportSlidesPdf } from "../src/index.ts";

describe.each(suggestedEdits)("%s", (_name, suggested, direct) => {
  it("is left out by default", async () => {
    for (const write of [exportPdf, exportSlidesPdf]) expect(await write(suggested)).toEqual(await write(plainDoc));
  });

  it("is made with \"accepted\"", async () => {
    for (const write of [exportPdf, exportSlidesPdf]) expect(await write(suggested, { suggestions: "accepted" })).toEqual(await write(direct));
  });
});
