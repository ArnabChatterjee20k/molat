// The static site in site/: every page is complete, and every link, anchor and script stays on the site.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";
import { filesUnder, readPage, readSitePage, tableCells, type Page } from "./site-pages.ts";

const siteDir = join(import.meta.dirname, "..", "site");
const htmlFiles = filesUnder(siteDir).filter((path) => path.endsWith(".html"));
const pages = new Map<string, Page>(htmlFiles.map((path) => [path, readSitePage(siteDir, path)]));

/** The page or file a relative reference names, from the page at `from`; null when it leaves the site. */
function resolveReference(from: string, reference: string): { path: string; fragment: string | null } | null {
  const hashAt = reference.indexOf("#");
  const pathPart = hashAt < 0 ? reference : reference.slice(0, hashAt);
  const fragment = hashAt < 0 ? null : decodeURIComponent(reference.slice(hashAt + 1));
  if (pathPart === "") return { path: from, fragment };
  let path = normalize(join(dirname(from), decodeURIComponent(pathPart))).replaceAll("\\", "/");
  if (path.startsWith("..")) return null;
  if (pathPart.endsWith("/") || (existsSync(join(siteDir, path)) && statSync(join(siteDir, path)).isDirectory())) path = `${path.replace(/\/$/, "")}/index.html`;
  return { path, fragment };
}

/** The linked files the site's build adds to site/ (deploy/pages/build-site.sh), by their path on the site and in the repository. */
const builtPages = new Map([
  ["agents.md", "docs/agents.md"],
  ["writer/index.html", "apps/writer/index.html"],
  ["playground/index.html", "apps/playground/index.html"],
  ["playground/offline.html", "apps/playground/offline.html"],
  ["playground/present.html", "apps/playground/present.html"],
  ["playground/suggestions.html", "apps/playground/suggestions.html"],
]);

describe("site", () => {
  it("has the landing page, the docs pages, a 404 page and .nojekyll", () => {
    const expected = [
      "index.html",
      "404.html",
      ...["index", "quick-start", "agents", "connect-an-agent", "run-the-playground", "documents-and-blocks", "transactions-and-actors", "undo-per-author", "schema", "collaboration", "offline-sync", "bring-your-own-backend", "git-repo-or-obsidian-vault", "agents-and-markdown", "presentation-mode", "packages", "molat-server", "backend-contracts"].map((name) => `docs/${name}.html`),
    ];
    for (const path of expected) expect(htmlFiles, path).toContain(path);
    expect(existsSync(join(siteDir, ".nojekyll"))).toBe(true);
  });

  for (const [path, page] of pages) {
    describe(path, () => {
      it("has a lang, a title and exactly one h1", () => {
        const html = page.tags.find((tag) => tag.name === "html");
        expect(html?.attrs.get("lang")).toBeTruthy();
        const title = page.tags.find((tag) => tag.name === "title");
        expect(title).toBeDefined();
        const titleText = page.html.slice(title!.end, page.html.indexOf("</title>", title!.end)).trim();
        expect(titleText.length).toBeGreaterThan(0);
        expect(page.tags.filter((tag) => tag.name === "h1")).toHaveLength(1);
      });

      it("has no placeholder links, inline handlers or design holes", () => {
        for (const tag of page.tags) {
          expect(tag.attrs.get("href"), `${tag.name} in ${path}`).not.toBe("#");
          expect(tag.attrs.get("href") ?? "", `${tag.name} in ${path}`).not.toMatch(/^\s*javascript:/i);
          for (const name of tag.attrs.keys()) expect(name, `<${tag.name}> in ${path}`).not.toMatch(/^on/);
        }
        expect(page.html).not.toContain("{{");
        expect(page.html).not.toContain("<sc-");
      });

      it("loads scripts only from the site and links elsewhere only over https", () => {
        for (const tag of page.tags) {
          if (tag.name === "script") {
            const src = tag.attrs.get("src");
            if (src !== undefined) expect(src, `script in ${path}`).not.toMatch(/^([a-z][a-z0-9+.-]*:|\/\/)/i);
          }
          for (const name of ["href", "src"]) {
            const value = tag.attrs.get(name);
            if (value === undefined) continue;
            if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//")) expect(value, `${name} in ${path}`).toMatch(/^https:\/\//);
          }
        }
      });

      // Narrow screens hide the header row and show each cell's label instead.
      it("labels every table cell with its column's header", () => {
        for (const { label, header } of tableCells(page)) {
          expect(header, `a cell labelled ${label} in ${path} has a column header`).toBeDefined();
          expect(label, `a cell in ${path}`).toBe(header);
        }
      });

      it("has relative links that resolve to a file and an anchor", () => {
        for (const tag of page.tags) {
          for (const name of ["href", "src"]) {
            const value = tag.attrs.get(name);
            if (value === undefined || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//")) continue;
            expect(value.startsWith("/"), `${name}="${value}" in ${path} is root-relative`).toBe(false);
            const target = resolveReference(path, value);
            const builtFrom = target === null ? undefined : builtPages.get(target.path);
            if (builtFrom !== undefined) {
              expect(existsSync(join(siteDir, "..", builtFrom)), `${name}="${value}" in ${path}: no ${builtFrom}`).toBe(true);
              continue;
            }
            expect(target, `${name}="${value}" in ${path} leaves the site`).not.toBeNull();
            expect(existsSync(join(siteDir, target!.path)), `${name}="${value}" in ${path}: no ${target!.path}`).toBe(true);
            if (target!.fragment) {
              const targetPage = pages.get(target!.path);
              expect(targetPage?.ids.has(target!.fragment), `${name}="${value}" in ${path}: no #${target!.fragment} in ${target!.path}`).toBe(true);
            }
          }
        }
      });
    });
  }

  it("styles every class the docs and the 404 page use", () => {
    const css = readFileSync(join(siteDir, "assets/site.css"), "utf8");
    const styled = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((match) => match[1]));
    for (const [path, page] of pages) {
      if (path === "index.html") continue; // Its live pieces use classes as names, too.
      for (const { attrs } of page.tags) for (const name of (attrs.get("class") ?? "").split(/\s+/)) if (name !== "") expect(styled, `class "${name}" in ${path}`).toContain(name);
    }
  });

  it("loads nothing from other sites", () => {
    for (const [path, page] of pages) {
      for (const tag of page.tags) {
        const loaded = tag.name === "link" ? tag.attrs.get("href") : tag.attrs.get("src");
        // The 404 page is served for any path, so it names its own files by their full address.
        if (loaded !== undefined) expect(loaded.replace("https://arnabchatterjee20k.github.io/molat/", ""), `${tag.name} in ${path}`).not.toMatch(/^([a-z][a-z0-9+.-]*:|\/\/)/i);
      }
    }
    for (const path of filesUnder(siteDir).filter((name) => name.endsWith(".css"))) expect(readFileSync(join(siteDir, path), "utf8"), path).not.toMatch(/url\(["']?(https?:|\/\/)|@import/i);
  });

  it("marks the current page in every docs sidebar", () => {
    for (const [path, page] of pages) {
      if (!path.startsWith("docs/")) continue;
      const current = page.tags.filter((tag) => tag.name === "a" && tag.attrs.get("aria-current") === "page" && tag.attrs.get("href") === path.slice("docs/".length));
      expect(current.length, path).toBeGreaterThan(0);
    }
  });

  it("has a search index whose entries resolve", () => {
    const source = readFileSync(join(siteDir, "assets", "search-index.js"), "utf8");
    const index = JSON.parse(source.slice(source.indexOf("["), source.lastIndexOf("]") + 1)) as { title: string; href: string; headings: { id: string; text: string }[] }[];
    const docsPages = htmlFiles.filter((path) => path.startsWith("docs/"));
    expect(index.map((entry) => entry.href).sort()).toEqual([...docsPages].sort());
    for (const entry of index) {
      const page = pages.get(entry.href)!;
      for (const heading of entry.headings) expect(page.ids.has(heading.id), `${entry.href}#${heading.id}`).toBe(true);
    }
  });
});

describe("readPage", () => {
  it("reads attributes in any quoting and skips comments and script content", () => {
    const page = readPage(`<!-- <a href="#"> --><a id=x href='a.html' data-label="1 > 0">t</a><script>if (a < b) "<a href=#>";</script><p id="y">`);
    expect(page.tags.map((tag) => tag.name)).toEqual(["a", "script", "p"]);
    expect(page.tags[0]!.attrs.get("href")).toBe("a.html");
    expect(page.tags[0]!.attrs.get("data-label")).toBe("1 > 0");
    expect([...page.ids]).toEqual(["x", "y"]);
  });

  it("decodes character references in attribute values", () => {
    expect(readPage(`<a href="x.css?a=1&amp;b=2">`).tags[0]!.attrs.get("href")).toBe("x.css?a=1&b=2");
  });
});

describe("tableCells", () => {
  it("gives each cell the header of its column, counting a row's own header and skipping tables without a wrapper", () => {
    const page = readPage(
      `<div class="table-wrap"><table><thead><tr><th>Name</th><th><code>a &amp; b</code></th></tr></thead><tbody><tr><th scope="row">x</th><td data-label="a &amp; b">1</td><td>2</td></tr></tbody></table></div><div class="table-wrap"><table><tr><td data-label="Name">3</td></tr></table></div><p><table><tr><td>4</td></tr></table>`,
    );
    expect(tableCells(page)).toEqual([
      { label: "a & b", header: "a & b" },
      { label: undefined, header: undefined },
      { label: "Name", header: undefined },
    ]);
  });
});
