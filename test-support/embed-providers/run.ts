// Asks every embed provider whether it still works as packages/embeds expects (#76). Uses the network.
// Run: npm run check:embeds [-- --json report.json]. The statuses and exit codes are in packages/embeds/README.md.
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { defaultProviders } from "@molat/embeds";
import { checkProviders, exitCodeFor, tableOf } from "./check.ts";
import { sampleLinks } from "./samples.ts";

try {
  const { values } = parseArgs({ options: { json: { type: "string" } } });
  const reports = await checkProviders(defaultProviders, sampleLinks);
  console.log(tableOf(reports));
  if (values.json !== undefined) writeFileSync(values.json, `${JSON.stringify({ checkedAt: new Date().toISOString(), providers: reports }, null, 2)}\n`);
  process.exitCode = exitCodeFor(reports);
} catch (error) {
  console.error(error);
  process.exitCode = 3;
}
