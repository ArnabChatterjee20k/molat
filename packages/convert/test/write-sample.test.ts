import { writeFileSync } from "node:fs";
import { it } from "vitest";
import { exportDocx } from "../src/index.ts";
import { sampleDoc } from "./sample.ts";
it.runIf(process.env.MOLAT_SAMPLE_OUT)("writes the sample .docx for manual checks", async () => {
  writeFileSync(process.env.MOLAT_SAMPLE_OUT!, await exportDocx(sampleDoc));
});
