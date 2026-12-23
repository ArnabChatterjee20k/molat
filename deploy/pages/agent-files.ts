// The files agents read on the site, made from the repository when the site is built: the setup prompt (docs/agents.md)
// and a Markdown copy of every docs page. Nothing here is committed twice, so the copies can't differ from their source.
// Usage: node deploy/pages/agent-files.ts <folder that holds a copy of site/>
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultSchemaSpec } from "@molat/engine";
import { fromHTML, toMarkdown } from "@molat/format";

/** Where the site is served. Links in the Markdown are absolute, so they still work when the text is copied elsewhere. */
export const siteUrl = "https://arnabchatterjee20k.github.io/molat/";

const root = join(import.meta.dirname, "../..");

/** An empty element that the build fills with the setup prompt. */
const promptPlace = /(<pre\b[^>]*\bdata-setup-prompt\b[^>]*>)<\/pre>/g;

/** The page with the setup prompt in the element marked `data-setup-prompt`. */
function withSetupPrompt(html: string, prompt: string): string {
  const text = prompt.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return html.replace(promptPlace, (_place, open: string) => `${open}${text}</pre>`);
}

/** The absolute address of a link on a docs page. A link to another docs page goes to its Markdown copy, which has no anchors. */
function absoluteLink(href: string, pagePath: string): string {
  const url = new URL(href, siteUrl + pagePath);
  if (url.href.startsWith(`${siteUrl}docs/`) && url.pathname.endsWith(".html")) {
    url.pathname = url.pathname.replace(/\.html$/, ".md");
    url.hash = "";
  }
  return url.href;
}

/** The content of a docs page as Markdown. Leaves out what only helps on the page: the path above the title, step numbers, and the previous and next links. */
export function pageMarkdown(html: string, pagePath: string): string {
  const content = html
    .slice(html.indexOf("<main"), html.indexOf("</main>"))
    .replace(/<p class="breadcrumb">.*?<\/p>/g, "")
    .replace(/<nav class="pager"[\s\S]*?<\/nav>/g, "")
    .replace(/<span class="(?:step|rule)-number">\d+<\/span>/g, "")
    // Markdown tables have no caption, and a linked card is a title and a text in one link.
    .replace(/<table>\s*<caption>(.*?)<\/caption>/g, "<p>$1</p><table>")
    .replace(/<a class="card" href="([^"]*)"><span class="card-title">(.*?)<\/span><p>(.*?)<\/p><\/a>/g, '<p><a href="$1">$2</a>: $3</p>')
    .replace(/(<a\b[^>]*\bhref=")([^"]*)"/g, (_link, before: string, href: string) => `${before}${absoluteLink(href, pagePath)}"`);
  const doc = fromHTML(content, defaultSchemaSpec);
  if (!doc.ok) throw new Error(`${pagePath}: ${doc.error.message}`);
  return toMarkdown(doc.value);
}

/** Every file the build adds to the site or changes in it, by path. */
export function agentFiles(siteDir: string): Map<string, string> {
  const prompt = readFileSync(join(root, "docs/agents.md"), "utf8");
  const files = new Map([["agents.md", prompt]]);
  files.set("index.html", withSetupPrompt(readFileSync(join(siteDir, "index.html"), "utf8"), prompt));
  for (const name of readdirSync(join(siteDir, "docs"))) {
    if (!name.endsWith(".html")) continue;
    const page = withSetupPrompt(readFileSync(join(siteDir, "docs", name), "utf8"), prompt);
    const markdownName = name.replace(/\.html$/, ".md");
    files.set(`docs/${name}`, page.replace("</head>", `<link rel="alternate" type="text/markdown" href="${markdownName}">\n</head>`));
    files.set(`docs/${markdownName}`, pageMarkdown(page, `docs/${name}`));
  }
  return files;
}

if (process.argv[1] === import.meta.filename) {
  const siteDir = process.argv[2];
  if (!siteDir) throw new Error("usage: node deploy/pages/agent-files.ts <folder that holds a copy of site/>");
  for (const [path, text] of agentFiles(siteDir)) writeFileSync(join(siteDir, path), text);
}
