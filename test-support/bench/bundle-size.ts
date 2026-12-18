// Size of the playground build in gzip, against budgets (#36): every JavaScript and CSS file of every playground page
// (the editor, presentation, offline, embeds and the rest), not what one page downloads. Sizes don't vary between runs,
// so the budgets sit about 25% above the 399 KiB of JavaScript and 216 KiB largest file measured on CI in December 2026
// (CSS: 5.5 KiB, budget 12 KiB): room for ordinary growth, not for a dependency that doubles it.
// Run after `npm run build -w @molat/playground`: node test-support/bench/bundle-size.ts
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { report, type Measurement } from "./budget.ts";

const dist = process.env.MOLAT_BUNDLE_DIR ?? "apps/playground/dist/_app";
const files = readdirSync(dist).filter((name) => /\.(js|css)$/.test(name));
if (files.length === 0) throw new Error(`no built files in ${dist}; run the playground build first`);

const sizes = files.map((name) => ({ name, kib: gzipSync(readFileSync(join(dist, name)), { level: 9 }).length / 1024 }));
const total = (extension: string) => sizes.filter((s) => s.name.endsWith(extension)).reduce((sum, s) => sum + s.kib, 0);
const largest = sizes.filter((s) => s.name.endsWith(".js")).sort((a, b) => b.kib - a.kib)[0]!;

const measurements: Measurement[] = [
  { name: "all JavaScript, gzip", value: total(".js"), unit: "KiB", budget: 500, envName: "MOLAT_BUNDLE_JS_KIB" },
  { name: "all CSS, gzip", value: total(".css"), unit: "KiB", budget: 12, envName: "MOLAT_BUNDLE_CSS_KIB" },
  { name: "largest JavaScript file, gzip", value: largest.kib, unit: "KiB", budget: 280, envName: "MOLAT_BUNDLE_LARGEST_KIB", note: largest.name },
];
const over = report("bundle-size", "Bundle size (playground build)", `Gzip level 9 of the files in ${dist}, ${files.length} files. CI fails when a measure reaches its budget.`, measurements);
console.log(sizes.sort((a, b) => b.kib - a.kib).slice(0, 10).map((s) => `${s.kib.toFixed(1)} KiB  ${s.name}`).join("\n"));
if (over.length > 0) {
  console.error(`Over budget: ${over.join("; ")}`);
  process.exit(1);
}
