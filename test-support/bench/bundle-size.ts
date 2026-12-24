// Size of the playground build in gzip, against budgets (#36). Sizes don't vary between runs. Measured on CI in December 2026:
// - "first page", 459 KiB: what a visitor waits for when the editor opens: index.html's scripts and everything they import
//   at once. It is the measure to protect, so its budget stays close to it: 460 KiB. It was 481
//   before slides, history, the review of suggestions and the sample answer's reader were left out (#1168). An
//   `import()` that runs as soon as the page opens isn't counted, so don't use one to get under the budget.
// - "all JavaScript", 686 KiB: every playground page and every part loaded on demand (exports, presentation, offline,
//   embeds). No page waits for all of it, but the service worker fetches it in the background for offline use. Its budget
//   is 690 KiB: room for features, not for a dependency that doubles it. It was 660 before the demo saved Word files,
//   whose writer is 11 KiB, and 680 before those, slides and OpenDocument files had equations.
// - The largest file, 160 KiB, and CSS, 6 KiB, have more room.
// Run after `npm run build -w @molat/playground`: node test-support/bench/bundle-size.ts
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { report, type Measurement } from "./budget.ts";

const dist = process.env.MOLAT_BUNDLE_DIR ?? "apps/playground/dist/_app";
const files = readdirSync(dist).filter((name) => /\.(js|css)$/.test(name));
if (files.length === 0) throw new Error(`no built files in ${dist}; run the playground build first`);

const sizes = files.map((name) => ({ name, kib: gzipSync(readFileSync(join(dist, name)), { level: 9 }).length / 1024 }));
const total = (extension: string) => sizes.filter((s) => s.name.endsWith(extension)).reduce((sum, s) => sum + s.kib, 0);
const largest = sizes.filter((s) => s.name.endsWith(".js")).sort((a, b) => b.kib - a.kib)[0]!;

/** The page's script files with everything they import statically; `import()` loads on demand and doesn't count. */
function filesLoadedBy(page: string): Set<string> {
  const site = dirname(dist);
  const loaded = new Set<string>();
  const waiting = [...readFileSync(join(site, page), "utf8").matchAll(/(?:src|href)="\.?\/?([^"]+\.js)"/g)].map((match) => join(site, match[1]!));
  for (let file = waiting.pop(); file !== undefined; file = waiting.pop()) {
    if (loaded.has(file)) continue;
    loaded.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(/(?:\bfrom|\bimport)\s*"(\.[^"]+\.js)"/g)) waiting.push(join(dirname(file), match[1]!));
  }
  if (loaded.size === 0) throw new Error(`${page} loads no scripts; has the build's layout changed?`);
  return loaded;
}
const firstPage = [...filesLoadedBy("index.html")].reduce((sum, file) => sum + gzipSync(readFileSync(file), { level: 9 }).length / 1024, 0);

const measurements: Measurement[] = [
  { name: "first page's JavaScript, gzip", value: firstPage, unit: "KiB", budget: 460, envName: "MOLAT_BUNDLE_FIRST_PAGE_KIB" },
  { name: "all JavaScript, gzip", value: total(".js"), unit: "KiB", budget: 690, envName: "MOLAT_BUNDLE_JS_KIB" },
  { name: "all CSS, gzip", value: total(".css"), unit: "KiB", budget: 12, envName: "MOLAT_BUNDLE_CSS_KIB" },
  { name: "largest JavaScript file, gzip", value: largest.kib, unit: "KiB", budget: 280, envName: "MOLAT_BUNDLE_LARGEST_KIB", note: largest.name },
];
const over = report("bundle-size", "Bundle size (playground build)", `Gzip level 9 of the files in ${dist}, ${files.length} files. CI fails when a measure reaches its budget.`, measurements);
console.log(sizes.sort((a, b) => b.kib - a.kib).slice(0, 10).map((s) => `${s.kib.toFixed(1)} KiB  ${s.name}`).join("\n"));
if (over.length > 0) {
  console.error(`Over budget: ${over.join("; ")}`);
  process.exit(1);
}
