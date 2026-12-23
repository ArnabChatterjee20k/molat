// Type-checks every code example in the docs against the packages (part of `npm run typecheck`), so an example
// that uses a name or an option that is gone fails CI. An interface an example shows must match the real one.
import { join } from "node:path";
import ts from "typescript";
import { type Example, readExamples, repoRoot } from "./examples.ts";

const folder = join(repoRoot, "test-support", "doc-examples");
const names = join(folder, "names.d.mts");

/** Examples of packages this repo doesn't install, by the file and a text in them. */
const notChecked: readonly (readonly [file: string, text: string])[] = [["docs/frameworks.md", '"@angular/core"'], ["docs/frameworks.md", "isCustomElement"]];

/** Where the real types are that the docs show as interfaces. */
const shownFrom = (file: string): string => (file.endsWith("schema.html") ? "@molat/engine" : "@molat/backend");

/** The example as a module of its own. Code stays on its lines, so an error points at the right one. */
function moduleOf({ file, code }: Example): string {
  // A function's body without the function, such as a component's.
  const body = /^return /m.test(code) ? `function Example() { ${code}\n}` : code;
  const shown = [...code.matchAll(/^(?:interface|type) (\w+)/gm)].map(([, name]) => {
    const real = `import(${JSON.stringify(shownFrom(file))}).${name}`;
    return `((shown: ${name}, real: ${real}): void => { const a: ${real} = shown; const b: ${name} = real; const c: keyof ${name} = null! as keyof ${real}; });`;
  });
  return `${body}\n${shown.join("\n")}\nexport {};\n`;
}

const examples = readExamples().filter((example) => !notChecked.some(([file, text]) => example.file === file && example.code.includes(text)));
const modules = new Map(examples.map((example, index) => [join(folder, `example-${index}.${example.language}`), { example, text: moduleOf(example) }]));

const config = ts.getParsedCommandLineOfConfigFile(join(repoRoot, "tsconfig.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })!;
const options: ts.CompilerOptions = { ...config.options, noEmit: true, allowJs: true, checkJs: false, noUnusedLocals: false, noUnusedParameters: false, jsx: ts.JsxEmit.ReactJSX };
const host = ts.createCompilerHost(options);
const { fileExists, readFile, getSourceFile } = host;
host.fileExists = (path) => modules.has(path) || fileExists(path);
host.readFile = (path) => modules.get(path)?.text ?? readFile(path);
host.getSourceFile = (path, target, ...rest) => {
  const made = modules.get(path);
  return made ? ts.createSourceFile(path, made.text, target, true) : getSourceFile(path, target, ...rest);
};

const program = ts.createProgram([names, ...modules.keys()], options, host);
let errors = 0;
for (const path of [names, ...modules.keys()]) {
  const source = program.getSourceFile(path)!;
  for (const { start, messageText } of [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]) {
    errors++;
    const { line } = source.getLineAndCharacterOfPosition(start ?? 0);
    const example = modules.get(path)?.example;
    const place = !example ? `${names}:${line + 1}` : /^\d+$/.test(example.at) ? `${example.file}:${Number(example.at) + line}` : `${example.file}#${example.at}, line ${line + 1}`;
    console.error(`${place}: ${ts.flattenDiagnosticMessageText(messageText, "\n")}`);
  }
}
console.log(`${modules.size} examples in the docs checked, ${errors} errors`);
process.exitCode = errors > 0 ? 1 : 0;
