import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { decodeText } from "../../../test-support/site-pages.ts";

const root = join(import.meta.dirname, "../../..");

it("the agent.ts sample on the page typechecks in strict mode", () => {
  const page = readFileSync(join(root, "site/index.html"), "utf8");
  const sample = decodeText(/<pre id="agent-code">(.*?)<\/pre>/s.exec(page)![1]!.replace(/<[^>]*>/g, ""));
  // The sample starts where an app already has its editor.
  const source = `${sample}\ndeclare const editor: import("@molat/engine").Editor;\n`;
  const { config } = ts.readConfigFile(join(root, "tsconfig.base.json"), ts.sys.readFile);
  const { options } = ts.convertCompilerOptionsFromJson(config.compilerOptions, root);
  const file = join(import.meta.dirname, "agent.ts");
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (path) => path === file || fileExists(path);
  host.readFile = (path) => (path === file ? source : readFile(path));
  host.getSourceFile = (path, ...rest) => (path === file ? ts.createSourceFile(path, source, ts.ScriptTarget.ES2023) : getSourceFile(path, ...rest));
  const program = ts.createProgram([file], options, host);
  const checked = program.getSourceFile(file)!;
  const problems = [...program.getSyntacticDiagnostics(checked), ...program.getSemanticDiagnostics(checked)];
  expect(problems.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, " "))).toEqual([]);
});
