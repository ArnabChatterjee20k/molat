// The code examples in the site's docs pages, docs/ and the READMEs.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { filesUnder, readSitePage, textOf } from "../site-pages.ts";

export const repoRoot = join(import.meta.dirname, "..", "..");

export interface Example {
  /** The file, from the repo root. */
  readonly file: string;
  /** Where in the file: the line the code starts on, or the id of its element on a site page. */
  readonly at: string;
  readonly language: "ts" | "tsx" | "js";
  readonly code: string;
}

const codeLanguages: ReadonlySet<string> = new Set(["ts", "tsx", "js"]);

/** What a block on a site page that isn't JavaScript or TypeScript starts with: a command, a request, JSON or Markdown. */
const otherText = /^(?:git |npm |npx |docker |curl |POST |[A-Z_]+=|#|\{|a \{\+\+|\/\/ A text range|Read )/;

/** The fenced blocks of a Markdown file, with their language. */
export function readMarkdownExamples(file: string, markdown: string): Example[] {
  const examples: Example[] = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const language = /^```(\w*)/.exec(lines[i]!)?.[1];
    if (language === undefined) continue;
    const start = ++i;
    while (i < lines.length && !lines[i]!.startsWith("```")) i++;
    if (codeLanguages.has(language)) examples.push({ file, at: String(start + 1), language: language as Example["language"], code: lines.slice(start, i).join("\n") });
  }
  return examples;
}

function markdownFiles(): string[] {
  const readmes = ["packages", "apps", "examples/backends"].flatMap((folder) => readdirSync(join(repoRoot, folder)).map((name) => `${folder}/${name}/README.md`));
  return ["README.md", "site/setup.md", ...filesUnder(join(repoRoot, "docs")).map((path) => `docs/${path}`), ...readmes].filter((path) => path.endsWith(".md") && existsSync(join(repoRoot, path)));
}

function readSiteExamples(): Example[] {
  const docs = join(repoRoot, "site", "docs");
  return filesUnder(docs)
    .filter((path) => path.endsWith(".html"))
    .flatMap((path) => {
      const page = readSitePage(docs, path);
      return page.tags
        .filter((tag) => tag.name === "pre")
        .flatMap((tag): Example[] => {
          const file = `site/docs/${path}`;
          const id = tag.attrs.get("id");
          const code = id === undefined ? undefined : textOf(page, id)?.trim();
          if (id === undefined || code === undefined) throw new Error(`${file}: a <pre> has no id, so its example can't be checked`);
          return code === "" || otherText.test(code) ? [] : [{ file, at: id, language: "ts", code }];
        });
    });
}

export function readExamples(): Example[] {
  return [...readSiteExamples(), ...markdownFiles().flatMap((file) => readMarkdownExamples(file, readFileSync(join(repoRoot, file), "utf8")))];
}

/** The example in `file` that contains `text`. Throws unless there is exactly one, so a test notices when the docs change. */
export function exampleWith(file: string, text: string): Example {
  const found = readExamples().filter((example) => example.file === file && example.code.includes(text));
  if (found.length !== 1) throw new Error(`${file} has ${found.length} examples with ${JSON.stringify(text)}, not 1`);
  return found[0]!;
}
