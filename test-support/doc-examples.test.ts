// Runs the docs' code examples that need no browser or server, as they are written (#99). Every example's types
// are checked by doc-examples/check-types.ts, which `npm run typecheck` runs.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as backendGit from "@molat/backend-git";
import * as convert from "@molat/convert";
import * as engine from "@molat/engine";
import type { Block, Doc, Editor } from "@molat/engine";
import * as format from "@molat/format";
import * as pdf from "@molat/pdf";
import * as present from "@molat/present";
import * as sync from "@molat/sync";
import { describe, expect, it, vi } from "vitest";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { exampleWith, readMarkdownExamples } from "./doc-examples/examples.ts";
import { runExample } from "./doc-examples/run.ts";
import { readSitePage, textOf } from "./site-pages.ts";

const siteDocs = join(import.meta.dirname, "..", "site", "docs");
const pageText = (page: string, id: string): string => textOf(readSitePage(siteDocs, page), id)!;
const documentsPage = readSitePage(siteDocs, "documents-and-blocks.html");
/** The document the "Documents and blocks" page shows. */
const doc = JSON.parse(textOf(documentsPage, "code-9")!) as Doc;
const textOfBlock = (block: Block): string => block.content!.map((inline) => ("text" in inline ? inline.text : "")).join("");
const textIn = (from: Doc, blockId: string): string => textOfBlock(engine.findBlock(from, blockId)!);
const modules = {
  "@molat/backend-git": backendGit,
  "@molat/convert": convert,
  "@molat/engine": engine,
  "@molat/format": format,
  "@molat/pdf": pdf,
  "@molat/present": present,
  "@molat/sync": sync,
  yjs: Y,
};

describe("reading examples", () => {
  it("takes the code fences of a Markdown file, with the line each starts on", () => {
    expect(readMarkdownExamples("a.md", "# A\n\n```ts\nlet a = 1;\n```\n\n```bash\nls\n```\n\n```js\nb();\nc();\n```\n")).toEqual([
      { file: "a.md", at: "4", language: "ts", code: "let a = 1;" },
      { file: "a.md", at: "12", language: "js", code: "b();\nc();" },
    ]);
  });

  it("reads fences in a list, and ones that spell the language out", () => {
    expect(readMarkdownExamples("a.md", "- First:\n\n  ```typescript\n  if (a) {\n    b();\n  }\n  ```\n\n```jsx\n<b />;\n```\n")).toEqual([
      { file: "a.md", at: "4", language: "ts", code: "if (a) {\n  b();\n}" },
      { file: "a.md", at: "10", language: "jsx", code: "<b />;" },
    ]);
  });

  it("refuses an example that isn't there, so a changed page can't leave a test running nothing", () => {
    expect(() => exampleWith("README.md", "no such code")).toThrow("0 examples");
  });
});

describe("documents", () => {
  it("the example document is valid, and is the one the Markdown example shows", () => {
    expect(engine.validateDoc(doc, engine.createSchema(engine.defaultSchemaSpec))).toMatchObject({ ok: true });
    const read = format.fromMarkdown(pageText("agents.html", "groceries-md"), engine.defaultSchemaSpec);
    expect(read).toMatchObject({ ok: true });
  });

  it("Markdown with ids reads back as the same document, and without ids has none", async () => {
    const useDoc = vi.fn();
    const { text, plain } = await runExample(exampleWith("site/docs/agents-and-markdown.html", "useDoc"), { modules, given: { doc, useDoc }, results: ["text", "plain"] });
    // The reader leaves out attributes that have their default value, so the two are compared as Markdown.
    expect(useDoc).toHaveBeenCalledOnce();
    expect(format.toMarkdown(useDoc.mock.calls[0]![0], { ids: true })).toBe(text);
    expect(text).toContain("b:p1");
    expect(plain).not.toContain("b:p1");
  });

  it("an agent's edited Markdown is read", async () => {
    const editedText = format.toMarkdown(doc, { ids: true }).replace("today", "tomorrow");
    const { result } = await runExample(exampleWith("site/docs/agents.html", "editedText"), { modules, given: { doc, editedText }, results: ["result"] });
    expect(textIn(result.value, "p1")).toBe("Buy these tomorrow:");
  });

  it("exports to Word and EPUB, from a Word file", async () => {
    const bytes = await convert.exportDocx(doc);
    const { doc: read, docx, epub } = await runExample(exampleWith("site/docs/packages.html", "exportEpub"), { modules, given: { bytes }, results: ["doc", "docx", "epub"] });
    expect(Array.from(engine.textBlocks(read as Doc), textOfBlock)).toEqual(["Groceries", "Buy these today:", "Milk"]);
    for (const file of [docx, epub]) expect(String.fromCharCode(...file.slice(0, 2))).toBe("PK");
  });
});

describe("editing", () => {
  it.each([["site/docs/agents.html", "release-notes"], ["docs/agents.md", "notes-bot"], ["site/index.html", "blockHash(p1)"]])("%s: an agent edits a block it has read", async (file, text) => {
    const { editor, result } = await runExample(exampleWith(file, text), { modules, given: { doc }, results: ["editor", "result"] });
    expect(result).toMatchObject({ ok: true });
    expect(textIn(editor.doc, "p1")).toBe("Update: Buy these today:");
  });

  it("commands and transactions", async () => {
    const log = vi.fn();
    const { editor, result, stop } = await runExample(exampleWith("site/docs/transactions-and-actors.html", "toggleMark"), { modules, given: { doc, console: { log } }, results: ["editor", "result", "stop"] });
    expect(result).toMatchObject({ ok: true });
    expect(engine.findBlock(editor.doc, "p1")).toBeUndefined();
    expect(engine.findBlock(editor.doc, "h1")!.content).toEqual([{ text: "Groceries", marks: [{ type: "bold" }] }]);
    editor.apply({ actor: editor.actor, ops: [{ type: "remove_block", blockId: "l1" }] });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]!.slice(0, 1)).toEqual([{ kind: "user", id: "ana" }]);
    stop();
    editor.run("undo");
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("a custom block with a command of its own", async () => {
    const { editor } = await runExample(exampleWith("site/docs/schema.html", "defineBlock"), { modules, results: ["editor"] });
    expect(editor.doc.blocks[0]).toMatchObject({ type: "poll", attrs: { question: "Ship on Friday?" } });
  });

  it("undo takes back the user's edit and keeps the agent's", async () => {
    const start: Doc = { blocks: [{ id: "a", type: "paragraph", content: [{ text: "Start" }] }] };
    const agentTransaction = { actor: { kind: "agent", id: "writer" }, ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "b", type: "paragraph", content: [{ text: "From the agent" }] } }] };
    // The caret the page's text takes for granted.
    const createEditor = (options: Parameters<typeof engine.createEditor>[0]): Editor => engine.createEditor({ ...options, selection: { kind: "text", anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: 0 } } });
    const { editor } = await runExample(exampleWith("site/docs/undo-per-author.html", "agentTransaction"), { modules: { "@molat/engine": { ...engine, createEditor } }, given: { doc: start, agentTransaction }, results: ["editor"] });
    expect([textIn(editor.doc, "a"), textIn(editor.doc, "b")]).toEqual(["Start", "From the agent"]);
  });
});

describe("collaboration", () => {
  it("binds an editor to a Y.Doc, and shows where the others are", async () => {
    // "Filled by your provider": a Y.Doc is empty when it is made, and an editor needs a block.
    const filled = new Y.Doc();
    sync.bindYDoc(filled, { onRemoteTransaction: () => {} }).applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "w", type: "paragraph", content: [] } }]);
    const FilledDoc = function () { return filled; };
    const { ydoc, editor, binding } = await runExample(exampleWith("site/docs/collaboration.html", "readDoc(ydoc)"), { modules: { ...modules, yjs: { ...Y, Doc: FilledDoc } }, results: ["ydoc", "editor", "binding"] });
    expect(editor.apply({ actor: editor.actor, ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "paragraph", content: [{ text: "hi" }] } }] })).toMatchObject({ ok: true });
    expect(sync.readDoc(ydoc)).toEqual(editor.doc);

    const awareness = new Awareness(ydoc);
    const editorElement: { peers?: unknown } = {};
    const { presence } = await runExample(exampleWith("site/docs/collaboration.html", "presence.setSelection"), { modules, given: { awareness, editor, binding, editorElement }, results: ["presence"] });
    editor.apply({ actor: editor.actor, ops: [], selectionAfter: { kind: "text", anchor: { blockId: "x", offset: 1 }, head: { blockId: "x", offset: 1 } } });
    expect(awareness.getLocalState()).toMatchObject({ molat: { actor: { kind: "user", id: "ana" }, selection: { kind: "text", anchor: { blockId: "x", offset: 1 } } } });

    const bensAwareness = new Awareness(new Y.Doc());
    const bensPresence = sync.createPresence(bensAwareness, { actor: { kind: "user", id: "ben" }, binding });
    bensPresence.setSelection(editor.selection);
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(bensAwareness, [bensAwareness.clientID]), "ben");
    expect(editorElement.peers).toMatchObject([{ name: "ben", caret: { blockId: "x", offset: 1 } }]);

    for (const made of [bensPresence, bensAwareness]) made.destroy();
    presence.destroy();
    binding.destroy();
    awareness.destroy();
  });

  it("tells who made a remote change", async () => {
    const [ydoc, bensYdoc] = [new Y.Doc(), new Y.Doc()];
    sync.bindYDoc(bensYdoc, { onRemoteTransaction: () => {} }).applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "hi" }] } }]);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(bensYdoc));
    const editorOf = (id: string): Editor => engine.createEditor({ doc: sync.readDoc(ydoc), actor: { kind: "user", id } });
    const [awareness, bensAwareness] = [new Awareness(ydoc), new Awareness(bensYdoc)];
    const log = vi.fn();
    const { binding, presence } = await runExample(exampleWith("site/docs/collaboration.html", "actorOf"), { modules, given: { ydoc, editor: editorOf("ana"), awareness, console: { log } }, results: ["binding", "presence"] });

    const ben = editorOf("ben");
    const bensBinding = sync.bindEditor(bensYdoc, ben, { canWrite: true });
    const bensPresence = sync.createPresence(bensAwareness, { actor: ben.actor, binding: bensBinding });
    bensPresence.setSelection(ben.selection);
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(bensAwareness, [bensYdoc.clientID]), "ben");
    ben.apply({ actor: ben.actor, ops: [{ type: "insert_inline", blockId: "p", offset: 2, inlines: [{ text: "!" }] }] });
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(bensYdoc), "ben");
    expect(log.mock.calls).toEqual([[{ kind: "user", id: "ben" }]]);

    for (const made of [presence, bensPresence, binding, bensBinding, awareness, bensAwareness]) made.destroy();
  });
});

describe("slides", () => {
  it("makes slides, and exports them to PDF and PowerPoint", async () => {
    const { slides } = await runExample(exampleWith("site/docs/presentation-mode.html", "toSlides"), { modules, given: { doc }, results: ["slides"] });
    expect(slides).toMatchObject([{ index: 0, id: "h1", title: { content: [{ text: "Groceries" }] } }]);
    for (const key of ["index", "id", "title", "body", "notes"]) expect(slides[0]).toHaveProperty(key);

    const made = await runExample(exampleWith("site/docs/presentation-mode.html", "exportPptx"), { modules, given: { editor: engine.createEditor({ doc }) }, results: ["pdf", "handout", "pptx"] });
    for (const file of [made.pdf, made.handout]) expect(String.fromCharCode(...file.slice(0, 5))).toBe("%PDF-");
    expect(String.fromCharCode(...made.pptx.slice(0, 2))).toBe("PK");
  });
});

describe("a Git repository as the document store", () => {
  it.each(["site/docs/git-repo-or-obsidian-vault.html", "docs/git-repo-or-obsidian-vault.md"])("%s: loads, saves, and merges an edit from outside", async (file) => {
    const root = mkdtempSync(join(tmpdir(), "molat-doc-examples-"));
    try {
      const git = (...args: string[]): void => void execFileSync("git", args, { cwd: root, stdio: "pipe" });
      git("init", "-q");
      git("config", "user.name", "Ann");
      git("config", "user.email", "ann@example.com");
      const path = join(root, "projects", "launch.md");
      mkdirSync(join(root, "projects"));
      writeFileSync(path, "First\n\nSecond\n");
      git("add", ".");
      git("commit", "-qm", "Start");

      // The page's own path, /home/ann/vault, is this folder here.
      const createGitDocumentStore = (options: Parameters<typeof backendGit.createGitDocumentStore>[0]) => backendGit.createGitDocumentStore({ ...options, root });
      const { opened, version } = await runExample(exampleWith(file, "/home/ann/vault"), { modules: { "@molat/backend-git": { ...backendGit, createGitDocumentStore } }, given: { doc }, results: ["opened", "version"] });
      expect(opened.doc.blocks).toHaveLength(2);
      expect(readFileSync(path, "utf8")).toContain("# Groceries");

      // Someone changes the heading in the file while the paragraph is edited here.
      writeFileSync(path, readFileSync(path, "utf8").replace("Groceries", "Shopping"));
      git("commit", "-qam", "Outside");
      const edited: Doc = { blocks: doc.blocks.map((block) => (block.id === "p1" ? { ...block, content: [{ text: "Buy nothing" }] } : block)) };
      const given = { root, actor: { kind: "user", id: "ann" }, id: "projects/launch", doc: edited, baseVersion: version, version, editorDoc: edited };
      const saved = await runExample(exampleWith(file, "mergeOutsideEdits"), { modules, given: { ...given, createGitDocumentStore: backendGit.createGitDocumentStore }, results: ["editorDoc", "version"] });
      expect([textIn(saved.editorDoc, "h1"), textIn(saved.editorDoc, "p1")]).toEqual(["Shopping", "Buy nothing"]);
      expect(saved.version).not.toBe(version);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
