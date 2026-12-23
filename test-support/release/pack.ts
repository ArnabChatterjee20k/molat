// Builds every package in packages/ to JavaScript and type declarations and packs it as npm would publish it:
//   node test-support/release/pack.ts <folder for the tarballs>
// The packages here keep pointing at src/index.ts: only the copies that are packed point at dist/.
import { execFile } from "node:child_process";
import { cpSync, globSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { type Manifest, readPackages, repoRoot, undeclaredImports, unexpectedFiles, versionProblems } from "./manifests.ts";

/** Runs a command and returns what it printed. Throws with its output when it fails. */
export async function run(command: string, args: readonly string[], cwd: string): Promise<string> {
  try {
    return (await promisify(execFile)(command, args, { cwd, maxBuffer: 1 << 28, timeout: 180_000 })).stdout;
  } catch (error) {
    const { message, stdout, stderr } = error as Error & { stdout?: string; stderr?: string };
    throw new Error(`${message}\n${stdout ?? ""}${stderr ?? ""}`);
  }
}

/** The package.json an installed package has. `private` stays, so nothing is published by accident. */
export function publishedManifest(manifest: Manifest): Manifest {
  const { devDependencies: _, ...kept } = manifest;
  const built = (path: string): unknown => {
    const file = /^\.\/src\/(.+)\.ts$/.exec(path)?.[1];
    return file === undefined ? path : { types: `./dist/${file}.d.ts`, default: `./dist/${file}.js` };
  };
  const exact = Object.entries(manifest.dependencies ?? {}).map(([name, range]) => [name, name.startsWith("@molat/") ? manifest.version : range]);
  return {
    ...kept,
    exports: Object.fromEntries(Object.entries(manifest.exports).map(([entry, path]) => [entry, built(path)])) as Manifest["exports"],
    ...(manifest.dependencies && { dependencies: Object.fromEntries(exact) }),
  };
}

/** Packs every package into `folder` and returns each tarball's path by package name. */
export async function packAll(folder: string): Promise<Map<string, string>> {
  const packages = readPackages();
  const problems = versionProblems(packages.map(({ manifest }) => manifest));
  const build = mkdtempSync(join(tmpdir(), "molat-pack-"));
  try {
    await run(process.execPath, [join(repoRoot, "node_modules/typescript/bin/tsc"), "-p", join(repoRoot, "test-support/release/tsconfig.json"), "--outDir", join(build, "out")], repoRoot);
    mkdirSync(folder, { recursive: true });
    const staged = new Map<string, string>();
    for (const { folder: source, manifest } of packages) {
      const short = manifest.name.replace("@molat/", "");
      const copy = join(build, short);
      // Beside the code: README, NOTICE and other notes, styles, and what `files` names.
      const beside = manifest.files?.filter((path) => path !== "src") ?? globSync("*.{md,css}", { cwd: source });
      mkdirSync(copy, { recursive: true });
      for (const path of beside) cpSync(join(source, path), join(copy, path), { recursive: true });
      renameSync(join(build, "out", short, "src"), join(copy, "dist"));
      const sources = globSync("dist/**/*.{js,ts}", { cwd: copy }).map((path) => readFileSync(join(copy, path), "utf8"));
      if (sources.some((source) => /^\/\/# sourceMappingURL=/m.test(source))) problems.push(`${manifest.name} points at source maps, which aren't packed`);
      problems.push(...undeclaredImports(manifest, sources).map((name) => `${manifest.name} imports ${name}, which its package.json doesn't ask for`));
      writeFileSync(join(copy, "package.json"), `${JSON.stringify({ ...publishedManifest(manifest), files: ["dist", ...beside] }, null, 2)}\n`);
      staged.set(manifest.name, copy);
    }
    if (problems.length > 0) throw new Error(`The packages can't be released:\n${problems.join("\n")}`);
    const packed = await run("npm", ["pack", "--json", "--pack-destination", resolve(folder), ...staged.values()], build);
    const tarballs = JSON.parse(packed) as { name: string; filename: string; files: { path: string }[] }[];
    const unexpected = tarballs.flatMap(({ name, files }) => unexpectedFiles(files.map(({ path }) => path)).map((path) => `${name}: ${path}`));
    if (unexpected.length > 0) throw new Error(`These files don't belong in a package:\n${unexpected.join("\n")}`);
    return new Map(tarballs.map(({ name, filename }) => [name, join(resolve(folder), filename)]));
  } finally {
    rmSync(build, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [folder] = process.argv.slice(2);
  if (!folder) throw new Error("Say where the tarballs go: node test-support/release/pack.ts <folder>");
  for (const path of (await packAll(folder)).values()) console.log(path);
}
