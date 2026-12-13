// Content the schema doesn't know: the PDF writer leaves it out (keeping the text it can) and never fails on it. See issue #259.
import { defaultSchema, validateDoc } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { hiddenMarker, randomDocWithUnknown, seeded } from "../../../test-support/unknown-content.ts";
import { exportPdf } from "../src/index.ts";
import { doc, p, task, tasks, text } from "./kit.ts";
import { latin1, pageContents, readPdf } from "./read-pdf.ts";

describe("unknown content and extra fields", () => {
  it("exportPdf writes the known content and the text of unknown content, and leaves out unknown attrs and extra", async () => {
    for (let seed = 0; seed < propertyRuns(); seed++) {
      const { doc: input, shown } = randomDocWithUnknown(seeded(seed));
      expect(validateDoc(input, defaultSchema), `seed ${seed}`).toEqual({ ok: true });
      const bytes = await exportPdf(input);
      const read = await readPdf(bytes);
      // pdf.js may split a line into pieces; markers are short words, so each stays whole.
      const shownText = read.pageTexts.join("\n").replace(/\s+/g, " ");
      const missing = shown.filter((marker) => !shownText.includes(marker));
      expect(missing, `seed ${seed}: text left out`).toEqual([]);
      const everything = [read.text, JSON.stringify(read.info), JSON.stringify(read.outline), JSON.stringify(read.figureAlts), latin1(bytes)].join("\n");
      expect(everything.includes(hiddenMarker), `seed ${seed}: an unknown attr or extra field was written`).toBe(false);
    }
  }, 120_000);

  it("ticks a task checkbox for task items only, not for an unknown block's checked attr", async () => {
    const unknown = { id: "u1", type: "callout", attrs: { checked: true }, content: [text("other")] };
    const bytes = await exportPdf(doc(tasks(task(false, p(text("open"))), unknown)));
    const content = pageContents(bytes)[0]!;
    // Two boxes, no tick.
    expect(content.match(/ re S Q/g)!.length).toBe(2);
    expect(content.match(/1 J 1 j/g)).toBeNull();
  });
});
