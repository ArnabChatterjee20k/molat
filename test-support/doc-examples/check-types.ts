// Type-checks every code example in the docs against the packages (part of `npm run typecheck`), so an example
// that uses a name or an option that is gone fails CI. An interface an example shows must match the real one.
import { join } from "node:path";
import ts from "typescript";
import { type Example, readExamples, repoRoot, siteBlocksNotChecked } from "./examples.ts";

const folder = join(repoRoot, "test-support", "doc-examples");
const names = join(folder, "names.d.mts");
const styles = join(folder, "styles.d.ts");

/** Examples of packages this repo doesn't install, by the file and a text in them. */
const notChecked: readonly (readonly [file: string, text: string])[] = [["docs/frameworks.md", '"@angular/core"'], ["docs/frameworks.md", "isCustomElement"]];

/** The type of the values in the blocks that show values instead of code, each starting on a line of its own. */
const shownValues: ReadonlyMap<string, string> = new Map([
  ["site/docs/agents.html#code-4", "Result<Doc>"],
  ["site/docs/documents-and-blocks.html#code-9", "Doc"],
  ["site/docs/documents-and-blocks.html#code-10", "Selection"],
  ["site/docs/transactions-and-actors.html#code-11", "Actor"],
  ["site/docs/transactions-and-actors.html#code-13", "Result<Doc>"],
]);

/** Where the real types are that the docs show as interfaces. */
const shownFrom = (file: string): string => (file.endsWith("schema.html") ? "@molat/engine" : "@molat/backend");

const isJavaScript = (language: Example["language"]): boolean => language === "js" || language === "jsx";

/** The example as a module of its own. Code stays on its lines, so an error points at the right one. */
function moduleOf({ file, at, language, code }: Example): string {
  if (/^(?:\/\/.*\s+)*\{/.test(code) || shownValues.has(`${file}#${at}`)) {
    const type = shownValues.get(`${file}#${at}`);
    if (type === undefined) throw new Error(`${file}#${at} shows a value: add its type to shownValues in check-types.ts`);
    let count = 0;
    return `${code.replace(/^\{/gm, () => `const value${count++}: import("@molat/engine").${type.replace("<Doc>", '<import("@molat/engine").Doc>')} = {`).replaceAll("{ … }", "{}")}\nexport {};\n`;
  }
  // JavaScript has no `as const`, so an actor's or a selection's kind would be any string.
  if (isJavaScript(language)) return `${code.replace(/\bkind: ("\w+")/g, "kind: /** @type {const} */ ($1)")}\nexport {};\n`;
  // A function's body without the function, such as a component's.
  const body = /^return /m.test(code) ? `function Example() { ${code}\n}` : code;
  const shown = [...code.matchAll(/^(?:interface|type) (\w+)/gm)].map(([, name]) => {
    const real = `import(${JSON.stringify(shownFrom(file))}).${name}`;
    return `((shown: ${name}, real: ${real}): void => { const a: ${real} = shown; const b: ${name} = real; const c: keyof ${name} = null! as keyof ${real}; const d: keyof ${real} = null! as keyof ${name}; });`;
  });
  return `${body}\n${shown.join("\n")}\nexport {};\n`;
}

const examples = readExamples().filter((example) => !notChecked.some(([file, text]) => example.file === file && example.code.includes(text)));
const modules = new Map(examples.map((example, index) => [join(folder, `example-${index}.${example.language}`), { example, text: moduleOf(example) }]));

const config = ts.getParsedCommandLineOfConfigFile(join(repoRoot, "tsconfig.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })!;
const options: ts.CompilerOptions = { ...config.options, noEmit: true, allowJs: true, checkJs: true, noUnusedLocals: false, noUnusedParameters: false, noUncheckedSideEffectImports: true, jsx: ts.JsxEmit.ReactJSX };
const host = ts.createCompilerHost(options);
const { fileExists, readFile, getSourceFile } = host;
host.fileExists = (path) => modules.has(path) || fileExists(path);
host.readFile = (path) => modules.get(path)?.text ?? readFile(path);
host.getSourceFile = (path, target, ...rest) => {
  const made = modules.get(path);
  return made ? ts.createSourceFile(path, made.text, target, true) : getSourceFile(path, target, ...rest);
};

const paths = [...modules.keys()];
const program = ts.createProgram([names, styles, ...paths], options, host);
const scripts = paths.filter((path) => isJavaScript(modules.get(path)!.example.language));
const looseProgram = ts.createProgram([names, styles, ...scripts], { ...options, strict: false }, host);

function errorsIn(checker: ts.Program, path: string): { line: number; message: string }[] {
  const source = checker.getSourceFile(path)!;
  return [...checker.getSyntacticDiagnostics(source), ...checker.getSemanticDiagnostics(source)].map(({ start, messageText }) => ({
    line: source.getLineAndCharacterOfPosition(start ?? 0).line,
    message: ts.flattenDiagnosticMessageText(messageText, "\n"),
  }));
}

/**
 * JavaScript can't say that a value isn't null or what type a parameter has, which only strict rules ask for.
 * Loose rules can't follow `if (!result.ok)`. So a line is wrong when it is wrong by both.
 */
function errorsInScript(path: string): { line: number; message: string }[] {
  const strict = new Set(errorsIn(program, path).map(({ line }) => line));
  return errorsIn(looseProgram, path).filter(({ line }) => strict.has(line));
}

let errors = 0;
for (const path of [names, ...paths]) {
  const example = modules.get(path)?.example;
  for (const { line, message } of example && isJavaScript(example.language) ? errorsInScript(path) : errorsIn(program, path)) {
    errors++;
    const place = !example ? `${names}:${line + 1}` : /^\d+$/.test(example.at) ? `${example.file}:${Number(example.at) + line}` : `${example.file}#${example.at}, line ${line + 1}`;
    const isComparison = example !== undefined && line > example.code.split("\n").length - 1;
    if (isComparison) console.error(`${place}: an interface or type an example shows must be the one the package exports:`);
    console.error(`${place}: ${message}`);
  }
}
console.log(`${modules.size} examples in the docs checked, ${errors} errors`);
console.log(`Not checked, as they are commands, requests or Markdown: ${siteBlocksNotChecked().join(", ")}`);
process.exitCode = errors > 0 ? 1 : 0;
