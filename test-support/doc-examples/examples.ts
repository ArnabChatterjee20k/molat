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
  readonly language: "ts" | "tsx" | "js" | "jsx";
  readonly code: string;
}

const codeLanguages: ReadonlyMap<string, Example["language"]> = new Map([["ts", "ts"], ["typescript", "ts"], ["tsx", "tsx"], ["js", "js"], ["javascript", "js"], ["jsx", "jsx"]]);

/** What a block on a site page that isn't JavaScript or TypeScript starts with: a command, a request or Markdown. */
const otherText = /^(?:git |node |npm |npx |docker |curl |POST |[A-Z_]+=|#|a \{\+\+)/;

/** The fenced blocks of a Markdown file, with their language. */
export function readMarkdownExamples(file: string, markdown: string): Example[] {
  const examples: Example[] = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const fence = /^(\s*)```(\w*)/.exec(lines[i]!);
    if (!fence) continue;
    const start = ++i;
    while (i < lines.length && !lines[i]!.trimStart().startsWith("```")) i++;
    const language = codeLanguages.get(fence[2]!);
    // A fence in a list is indented, and so is its code.
    const code = lines.slice(start, i).map((line) => (line.startsWith(fence[1]!) ? line.slice(fence[1]!.length) : line));
    if (language) examples.push({ file, at: String(start + 1), language, code: code.join("\n") });
  }
  return examples;
}

function markdownFiles(): string[] {
  const readmes = ["packages", "apps", "examples/backends"].flatMap((folder) => readdirSync(join(repoRoot, folder)).map((name) => `${folder}/${name}/README.md`));
  return ["README.md", "site/setup.md", ...filesUnder(join(repoRoot, "docs")).map((path) => `docs/${path}`), ...readmes].filter((path) => path.endsWith(".md") && existsSync(join(repoRoot, path)));
}

/** The code in the `<script>`s of an HTML example, on the lines it has there. */
function scriptOf(html: string, place: string): string {
  let code = "";
  let isScript = false;
  // Odd parts are the script tags. Line breaks stay everywhere, so an error points at the right line.
  for (const [i, part] of html.split(/(<\/?script\b[^>]*>)/).entries()) {
    if (i % 2 === 1) isScript = !part.startsWith("</");
    code += i % 2 === 0 && isScript ? part : part.replace(/[^\n]/g, "");
  }
  if (code.trim() === "") throw new Error(`${place} is HTML without a script, so there is nothing to check: add it to otherText in examples.ts`);
  return code;
}

/** The blocks of the site's pages: the examples, and where the ones are that hold something else. */
function readSiteBlocks(): { examples: Example[]; others: string[] } {
  const site = join(repoRoot, "site");
  const examples: Example[] = [];
  const others: string[] = [];
  for (const path of filesUnder(site).filter((name) => name.endsWith(".html"))) {
    const page = readSitePage(site, path);
    for (const tag of page.tags) {
      // An empty one is filled in by the build or by a script.
      if (tag.name !== "pre" || page.html.startsWith("</pre>", tag.end)) continue;
      const file = `site/${path}`;
      const id = tag.attrs.get("id");
      const code = id === undefined ? undefined : textOf(page, id)?.trim();
      if (id === undefined || code === undefined) throw new Error(`${file}: a <pre> has no id, so its example can't be checked`);
      if (otherText.test(code)) others.push(`${file}#${id}`);
      else if (code.startsWith("<")) examples.push({ file, at: id, language: "js", code: scriptOf(code, `${file}#${id}`) });
      else examples.push({ file, at: id, language: /return <|=> <|^\s*</m.test(code) ? "tsx" : "ts", code });
    }
  }
  return { examples, others };
}

export function readExamples(): Example[] {
  return [...readSiteBlocks().examples, ...markdownFiles().flatMap((file) => readMarkdownExamples(file, readFileSync(join(repoRoot, file), "utf8")))];
}

/** The blocks of the site's pages that aren't checked, as `file#id`. */
export function siteBlocksNotChecked(): string[] {
  return readSiteBlocks().others;
}

/** The example in `file` that contains `text`. Throws unless there is exactly one, so a test notices when the docs change. */
export function exampleWith(file: string, text: string): Example {
  const found = readExamples().filter((example) => example.file === file && example.code.includes(text));
  if (found.length !== 1) throw new Error(`${file} has ${found.length} examples with ${JSON.stringify(text)}, not 1`);
  return found[0]!;
}
