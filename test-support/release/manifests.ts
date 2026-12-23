// The package.json files of the packages in packages/, and what must hold for them before a release.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

type Ranges = Readonly<Record<string, string>>;

export interface Manifest {
  readonly name: string;
  readonly version: string;
  readonly exports: Readonly<Record<string, string>>;
  readonly files?: readonly string[];
  readonly dependencies?: Ranges;
  readonly peerDependencies?: Ranges;
  readonly [field: string]: unknown;
}

export interface Package {
  readonly folder: string;
  readonly manifest: Manifest;
}

export function readPackages(): Package[] {
  const packages = join(repoRoot, "packages");
  return readdirSync(packages)
    .map((name) => join(packages, name))
    .filter((folder) => existsSync(join(folder, "package.json")))
    .map((folder) => ({ folder, manifest: JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Manifest }));
}

/** Packages whose objects the app hands to ours, which only works with one copy: the app has it, so ours ask for it as a peer. */
const sharedWithTheApp: readonly string[] = ["yjs"];

/**
 * Why these packages can't be released together, one sentence each. They have one version, they ask for each other as
 * "*" (packing writes the exact version), and they ask for the same range of a package from elsewhere, so an app
 * doesn't get two copies of it.
 */
export function versionProblems(manifests: readonly Manifest[]): string[] {
  const problems: string[] = [];
  const names = new Set(manifests.map(({ name }) => name));
  const [first] = manifests;
  const ranges = new Map<string, { range: string; askedBy: string }>();
  for (const { name, version, dependencies = {}, peerDependencies = {} } of manifests) {
    if (version !== first!.version) problems.push(`${name} is ${version}, but ${first!.name} is ${first!.version}`);
    for (const asked of sharedWithTheApp) if (asked in dependencies) problems.push(`${name} brings its own ${asked}: ask for it in peerDependencies`);
    for (const [asked, range] of [...Object.entries(dependencies), ...Object.entries(peerDependencies)]) {
      if (names.has(asked)) {
        if (range !== "*") problems.push(`${name} asks for ${asked} ${range}: write "*"`);
        continue;
      }
      if (asked.startsWith("@molat/")) problems.push(`${name} asks for ${asked}, which is not in packages/`);
      const known = ranges.get(asked);
      if (!known) ranges.set(asked, { range, askedBy: name });
      else if (known.range !== range) problems.push(`${name} asks for ${asked} ${range}, but ${known.askedBy} asks for ${known.range}`);
    }
  }
  return problems;
}

/** The packages that built code imports but its package.json doesn't ask for. An installed copy may not find them. */
export function undeclaredImports({ dependencies = {}, peerDependencies = {} }: Manifest, sources: readonly string[]): string[] {
  const declared = new Set(Object.keys({ ...dependencies, ...peerDependencies }));
  const missing = new Set<string>();
  for (const source of sources) {
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (/^(?:\.|node:)/.test(fileName)) continue;
      const name = fileName.split("/", fileName.startsWith("@") ? 2 : 1).join("/");
      if (!declared.has(name) && !declared.has(`@types/${name}`)) missing.add(name);
    }
  }
  return [...missing];
}

/** The packed files an app has no use for: anything beside the built code, its types, styles, notes and skills. */
export function unexpectedFiles(paths: readonly string[]): string[] {
  return paths.filter((path) => !/^(?:package\.json|LICENSE|[A-Z]+\.md|styles\.css|skills\/.+\.md|dist\/(?!.*\.(?:test|bench)\.).+\.(?:js|d\.ts))$/.test(path));
}
