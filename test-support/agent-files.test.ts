// What agents read on the site: docs/agents.md (the setup prompt), setup.md, llms.txt and a Markdown copy of every docs
// page. Every link, API name, command and setting in them has to exist in the repository.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as engine from "@molat/engine";
import type { Actor, Doc, MolatError, Operation, Result, Transaction } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { agentFiles, pageMarkdown, siteUrl } from "../deploy/pages/agent-files.ts";
import { filesUnder, readPage, textOf } from "./site-pages.ts";

const root = join(import.meta.dirname, "..");
const siteDir = join(root, "site");
const read = (path: string): string => readFileSync(join(root, path), "utf8");
const prompt = read("docs/agents.md");
const setup = read("site/setup.md");
const llms = read("site/llms.txt");
const built = agentFiles(siteDir);
const docsPages = filesUnder(siteDir).filter((path) => /^docs\/.*\.html$/.test(path));

const urlsIn = (text: string): string[] => [...text.matchAll(/https:\/\/[^\s)`>"]*[^\s)`>".,:;]/g)].map((match) => match[0]);
const sourceUnder = (dir: string): string =>
  filesUnder(join(root, dir)).filter((path) => path.endsWith(".ts")).map((path) => read(`${dir}/${path}`)).join("\n");

/** The codes that source gives errors: `fail("x", …)` and `code: "x"`. */
const errorCodesIn = (source: string): string[] => [...source.matchAll(/(?:\bfail\(\s*|\bcode: )"([a-z_]+)"/g)].map((match) => match[1]!);

/** The part of the prompt under this heading. */
function promptSection(heading: string): string {
  const start = prompt.indexOf(`\n## ${heading}\n`);
  if (start < 0) throw new Error(`docs/agents.md has no section "${heading}"`);
  const end = prompt.indexOf("\n## ", start + 1);
  return prompt.slice(start, end < 0 ? undefined : end);
}
const inlineCode = (text: string): string[] => [...text.replace(/```[\s\S]*?```/g, "").matchAll(/`([^`]+)`/g)].map((match) => match[1]!);

describe("the site's build", () => {
  it("fills the landing page's copy button and the agents page with docs/agents.md exactly", () => {
    expect(built.get("agents.md")).toBe(prompt);
    expect(textOf(readPage(built.get("index.html")!), "setup-prompt")).toBe(prompt);
    expect(textOf(readPage(built.get("docs/agents.html")!), "agent-prompt")).toBe(prompt);
    const buttons = readPage(built.get("index.html")!).tags.filter((tag) => tag.name === "button" && tag.attrs.get("data-copied-label")?.includes("agent"));
    expect(buttons.map((button) => button.attrs.get("data-copy-target"))).toEqual(["setup-prompt", "setup-prompt"]);
  });

  it("links every docs page to a Markdown copy with the same words", () => {
    expect(docsPages.length).toBeGreaterThan(0);
    for (const path of docsPages) {
      const html = built.get(path)!;
      const page = readPage(html);
      const link = page.tags.find((tag) => tag.name === "link" && tag.attrs.get("type") === "text/markdown");
      expect(link?.attrs.get("rel"), path).toBe("alternate");
      const markdown = built.get(`docs/${link!.attrs.get("href")}`);
      expect(markdown, path).toMatch(/^# \S/);

      const content = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
      const shown = content.replace(/<p class="breadcrumb">.*|<nav class="pager"[\s\S]*|<button[\s\S]*?<\/button>|<span class="(?:step|rule)-number">.*?<\/span>/g, "");
      const text = textOf(readPage(`<main id="all">${shown.replace(/^<main[^>]*>/, "").replace(/<[^>]*>/g, " ")}</main>`), "all")!;
      const words = (value: string): string[] => value.match(/[\p{L}\p{N}]+/gu) ?? [];
      const copied = new Set(words(markdown!));
      expect(words(text).filter((word) => !copied.has(word)), path).toEqual([]);
    }
  });

  it("writes links that work outside the page", () => {
    const markdown = pageMarkdown('<main><p><a href="quick-start.html#server">a</a> <a href="../writer/">b</a> <a href="#here">c</a> <a href="https://example.com/x.html#y">d</a></p></main>', "docs/index.html");
    expect(markdown).toBe(`[a](${siteUrl}docs/quick-start.md) [b](${siteUrl}writer/) [c](${siteUrl}docs/index.md) [d](https://example.com/x.html#y)\n`);
  });
});

describe("links in the files agents read", () => {
  /** The site's own files, and the pages of the two apps the build puts under writer/ and playground/. */
  const isOnSite = (path: string): boolean =>
    path === "" || built.has(path) || existsSync(join(siteDir, path)) || (/^(?:writer|playground)\//.test(path) && existsSync(join(root, "apps", path)));
  const texts = new Map([["docs/agents.md", prompt], ["site/setup.md", setup], ["site/llms.txt", llms], ...[...built].filter(([path]) => path.endsWith(".md"))]);

  it("go to a file of the site or of the repository", () => {
    for (const [name, text] of texts) {
      for (const url of urlsIn(text)) {
        if (url.startsWith(siteUrl)) expect(isOnSite(url.slice(siteUrl.length)), `${url} in ${name}`).toBe(true);
        const inRepository = /^https:\/\/(?:github\.com\/ArnabChatterjee20k\/molat\/(?:blob|tree)|raw\.githubusercontent\.com\/ArnabChatterjee20k\/molat)\/main\/([^#]*)/.exec(url);
        if (inRepository) expect(existsSync(join(root, inRepository[1]!)), `${url} in ${name}`).toBe(true);
      }
    }
  });

  it("connect the prompt, setup.md and llms.txt to each other", () => {
    const [promptUrl, setupUrl, llmsUrl] = ["agents.md", "setup.md", "llms.txt"].map((path) => siteUrl + path) as [string, string, string];
    expect(urlsIn(prompt)).toEqual(expect.arrayContaining([setupUrl, llmsUrl]));
    expect(urlsIn(setup)).toEqual(expect.arrayContaining([promptUrl, llmsUrl]));
    expect(urlsIn(llms)).toEqual(expect.arrayContaining([promptUrl, setupUrl]));
  });

  it("list every docs page and every published skill once in llms.txt", () => {
    const pages = docsPages.map((path) => siteUrl + path.replace(/\.html$/, ".md"));
    const listed = urlsIn(llms);
    expect(listed.filter((url) => url.startsWith(`${siteUrl}docs/`)).sort()).toEqual(pages.sort());
    for (const skill of readdirSync(join(root, "skills"))) expect(listed.filter((url) => url.endsWith(`/${skill}/SKILL.md`)), skill).toHaveLength(1);
  });
});

describe("API names in the setup prompt", () => {
  // A new or renamed operation fails the typecheck here, and then the test below until the prompt names it.
  const operations = Object.keys({
    insert_inline: true, remove_inline: true, add_mark: true, remove_mark: true, insert_block: true,
    remove_block: true, move_block: true, set_block: true, split_block: true, merge_block: true,
  } satisfies Record<Operation["type"], true>);
  const engineCodes = errorCodesIn(sourceUnder("packages/engine/src"));
  const code = promptSection("Editing through code");
  const example = /```js\n([\s\S]*?)```/.exec(code)![1]!;

  /** Runs the prompt's example on a document, and again after the block it read has changed. */
  function runExample(doc: Doc): { editor: engine.Editor; result: Result<Transaction> } {
    const body = example.replace(/import (\{.*\}) from "@molat\/engine";/, "const $1 = engine;");
    return new Function("engine", "doc", "console", `${body}\nreturn { editor, result };`)(engine, doc, { log: () => {} });
  }

  it("imports only what the engine exports, and its example applies as the agent", () => {
    const imported = /import \{(.*)\} from "@molat\/engine";/.exec(example)![1]!.split(",").map((name) => name.trim());
    for (const name of imported) expect(Object.keys(engine)).toContain(name);
    const { editor, result } = runExample({ blocks: [{ id: "p1", type: "paragraph", content: [{ text: "Hello" }] }] });
    expect(result.ok).toBe(true);
    expect(engine.contentText(engine.findBlock(editor.doc, "p1")!.content!)).toBe("Update: Hello");
    expect(result.ok && result.value.actor.kind).toBe("agent");
  });

  it("names the ten operations and nothing the engine doesn't have", () => {
    const { editor } = runExample({ blocks: [{ id: "p1", type: "paragraph", content: [{ text: "Hello" }] }] });
    const actor: Required<Actor> = { kind: "agent", id: "a", model: "m", runId: "r" };
    const stale = editor.apply({ actor, ops: [{ type: "remove_block", blockId: "p1" }], expectedBlocks: { p1: "changed" } });
    if (stale.ok) throw new Error("an edit with an old hash was applied");
    expect(stale.error.code).toBe("version_conflict");

    const names = inlineCode(code).flatMap((text) => text.replace("@molat/engine", "").match(/[$A-Za-z_][\w$]*/g) ?? []);
    const transaction: Required<Pick<Transaction, "actor" | "ops" | "expectedBlocks">> = { actor, ops: [], expectedBlocks: {} };
    const error: Required<Pick<MolatError, "code" | "message" | "fix">> = { code: "", message: "", fix: "" };
    const known = new Set([
      ...Object.keys(engine), ...operations, ...engineCodes, engine.ROOT_KEY,
      ...Object.keys(editor), ...Object.keys(actor), ...Object.keys(transaction), ...Object.keys(stale), ...Object.keys(error),
      "agent", "editor", "doc", "blocks",
    ]);
    expect(names.filter((name) => !known.has(name))).toEqual([]);
    expect(operations.filter((name) => !names.includes(name))).toEqual([]);
  });

  it("names only MCP tools, error codes and fields the server has", () => {
    const server = read("apps/server/src/mcp.ts");
    const tools = [...server.matchAll(/^ {6}name: "([a-z_]+)"/gm)].map((match) => match[1]!);
    expect(tools).toContain("read_document");
    const names = inlineCode(promptSection("Editing over MCP"));
    const known = new Set([...tools, ...errorCodesIn(server), ...engineCodes]);
    expect(names.filter((name) => /^[a-z]+(_[a-z]+)+$/.test(name) && !known.has(name))).toEqual([]);
    for (const field of ["hash", "expectedBlocks"]) expect(names).toContain(field);
    expect(server).toContain('"tools/list"');
  });
});

describe("setup.md", () => {
  const commands = [...setup.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1]!).join("");

  it("runs only scripts, files and settings that exist", () => {
    const workspaces = new Map(["apps", "packages"].flatMap((dir) => readdirSync(join(root, dir)).map((name) => {
      const manifest = JSON.parse(read(`${dir}/${name}/package.json`)) as { name: string; scripts?: Record<string, string> };
      return [manifest.name, manifest] as const;
    })));
    const scripts = [...commands.matchAll(/npm run (?:--silent )?(\S+) -w (\S+)/g)];
    expect(scripts.map((match) => match[1])).toEqual(["dev", "token"]);
    for (const [command, script, workspace] of scripts) expect(workspaces.get(workspace!)?.scripts, command).toHaveProperty(script!);

    const files = [...commands.matchAll(/(?:-f|vitest run) (\S+)/g)].map((match) => match[1]!);
    expect(files.length).toBeGreaterThan(1);
    for (const file of files) expect(existsSync(join(root, file)), file).toBe(true);

    const compose = read("deploy/compose/docker-compose.yml");
    for (const [name] of setup.matchAll(/MOLAT_\w+/g)) expect(compose).toContain(name);
    expect(compose).toContain(`\${MOLAT_AUTH_SECRET:-${/MOLAT_AUTH_SECRET=(\S+)/.exec(commands)![1]}}`);
  });

  it("names the Node version and the ports the repository uses", () => {
    const { engines } = JSON.parse(read("package.json")) as { engines: { node: string } };
    expect(setup).toContain(`Node ${engines.node.replace(">=", "")} or newer`);
    expect(read("apps/playground/vite.config.ts")).toContain("port: 5199");
    const compose = read("deploy/compose/docker-compose.yml");
    for (const port of ["8080", "5432", "9000"]) expect(compose).toMatch(new RegExp(`:-${port}\\}:${port}`));
    expect(new Set([...setup.matchAll(/(?:localhost|127\.0\.0\.1):(\d+)/g)].map((match) => match[1]))).toEqual(new Set(["5199", "8080"]));
  });
});
