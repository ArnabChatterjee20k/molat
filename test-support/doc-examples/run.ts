// Runs a code example from the docs as it is written, with the values its page leaves to the reader's app.
import ts from "typescript";
import type { Example } from "./examples.ts";

/**
 * Runs `example` and returns the values its `results` names have at the end. `given` are the names the example
 * uses and doesn't make; `modules` are what it may import, by specifier.
 */
export async function runExample(example: Example, { modules, given = {}, results = [] }: { modules: Readonly<Record<string, object>>; given?: Readonly<Record<string, unknown>>; results?: readonly string[] }): Promise<Record<string, any>> {
  const { outputText } = ts.transpileModule(example.code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: `example.${example.language}` });
  const use = (specifier: string): object => {
    if (!Object.hasOwn(modules, specifier)) throw new Error(`${example.file} (${example.at}) imports ${specifier}, which the test doesn't give it`);
    return modules[specifier]!;
  };
  const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<Record<string, any>>;
  // A block of its own, so the example may declare a name that is also given.
  const body = `{\n${outputText.replace('"use strict";', "")}\nreturn { ${results.join(", ")} };\n}`;
  return new AsyncFunction("require", "exports", ...Object.keys(given), body)(use, {}, ...Object.values(given));
}
