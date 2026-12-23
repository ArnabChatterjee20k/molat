import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isBackendError, type BackendErrorKind } from "@molat/backend";
import type { Block, Doc } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import { createGitDocumentStore, type GitDocumentStoreOptions } from "../src/index.ts";
import { createTestRepo, editor, type TestRepo } from "./test-repo.ts";

const repos: TestRepo[] = [];
function newRepo(): TestRepo {
  const repo = createTestRepo();
  repos.push(repo);
  return repo;
}
afterEach(() => {
  for (const repo of repos.splice(0)) repo.remove();
});

const storeFor = (repo: TestRepo, extra: Partial<GitDocumentStoreOptions> = {}) => createGitDocumentStore({ root: repo.root, actor: editor, mergeOutsideEdits: true, ...extra });
const para = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const notes = (a: string, b: string, c: string): Doc => ({ blocks: [para("a", a), para("b", b), para("c", c)] });
const textsOf = (doc: Doc): string[] => doc.blocks.map((block) => (block.content?.[0] as { text: string }).text);

async function failure(promise: Promise<unknown>): Promise<{ readonly kind: BackendErrorKind; readonly message: string }> {
  try {
    await promise;
  } catch (error) {
    if (isBackendError(error)) return { kind: error.kind, message: error.message };
    throw error;
  }
  throw new Error("expected a BackendError, but the call resolved");
}

/** A change made outside the editor: the file's text edited and committed, as a pull or another tool would. */
function editOutside(repo: TestRepo, path: string, from: string, to: string, options: { readonly commit: boolean } = { commit: true }): void {
  const file = join(repo.root, path);
  const before = readFileSync(file, "utf8");
  expect(before).toContain(from);
  writeFileSync(file, before.replace(from, to));
  if (options.commit) {
    repo.git("add", "--", path);
    repo.git("commit", "--quiet", "-m", "Edit outside the editor");
  }
}

describe("a save after the file changed outside the editor", () => {
  test("merges a block changed outside with a different block changed in the editor, as one commit", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const first = await store.save("note", notes("alpha", "beta", "gamma"), null);
    const loaded = await store.load("note");

    editOutside(repo, "note.md", "alpha", "alpha from a commit");
    const outsideHead = repo.git("rev-parse", "HEAD");
    const saved = await store.save("note", notes("alpha", "beta", "gamma from the editor"), loaded!.version);

    expect(saved.merge?.conflicts).toEqual([]);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha from a commit", "beta", "gamma from the editor"]);
    expect(saved.version).not.toBe(first.version);
    const reloaded = await store.load("note");
    expect(reloaded?.version).toBe(saved.version);
    expect(textsOf(reloaded!.doc)).toEqual(["alpha from a commit", "beta", "gamma from the editor"]);
    expect(repo.git("log", "--format=%s", "-n", "1")).toBe("Merge outside changes into note\n");
    expect(repo.git("rev-parse", "HEAD~1")).toBe(outsideHead);
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  test("finds the text the editor loaded in the file's commits when the store was restarted", async () => {
    const repo = newRepo();
    const { version } = await storeFor(repo).save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "beta", "beta from a commit");

    const restarted = storeFor(repo);
    const saved = await restarted.save("note", notes("alpha edited", "beta", "gamma"), version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha edited", "beta from a commit", "gamma"]);
  });

  test("finds the text the editor loaded when it was never committed", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha, saved in Obsidian", { commit: false });
    const loaded = await store.load("note");
    editOutside(repo, "note.md", "gamma", "gamma, saved in Obsidian", { commit: false });

    const saved = await store.save("note", notes("alpha, saved in Obsidian", "beta edited", "gamma"), loaded!.version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha, saved in Obsidian", "beta edited", "gamma, saved in Obsidian"]);
  });

  test("keeps the front matter, blocks added outside, and a block deleted outside", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    await store.save("note", notes("alpha", "beta", "gamma"), null);
    const original = readFileSync(join(repo.root, "note.md"), "utf8");
    const loaded = await store.load("note");
    writeFileSync(join(repo.root, "note.md"), `---\ntags: [a]\n---\n${original}\nAdded in Obsidian. <!-- b:z -->\n`.replace(/beta[^\n]*\n\n/, ""));

    const saved = await store.save("note", notes("alpha edited", "beta", "gamma"), loaded!.version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha edited", "gamma", "Added in Obsidian."]);
    expect(readFileSync(join(repo.root, "note.md"), "utf8").startsWith("---\ntags: [a]\n---\n")).toBe(true);
  });

  test("a block changed on both sides is a conflict by default, and nothing is written", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");
    const before = readFileSync(join(repo.root, "note.md"), "utf8");
    const head = repo.git("rev-parse", "HEAD");

    const result = await failure(store.save("note", notes("alpha from the editor", "beta", "gamma"), version));
    expect(result.kind).toBe("conflict");
    expect(result.message).toContain("1 blocks were changed on both sides");
    expect(readFileSync(join(repo.root, "note.md"), "utf8")).toBe(before);
    expect(repo.git("rev-parse", "HEAD")).toBe(head);
  });

  test("with blockConflicts keep-both, both texts are saved and the conflict is reported", async () => {
    const repo = newRepo();
    const store = storeFor(repo, { blockConflicts: "keep-both" });
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");

    const saved = await store.save("note", notes("alpha from the editor", "beta", "gamma"), version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha from a commit", "alpha from the editor", "beta", "gamma"]);
    expect(saved.merge!.conflicts).toEqual([{ blockId: "a", kind: "edited-on-both-sides", ourCopyId: saved.merge!.doc.blocks[1]!.id }]);
    const file = readFileSync(join(repo.root, "note.md"), "utf8");
    expect(file).toContain("alpha from a commit");
    expect(file).toContain("alpha from the editor");
    const reloaded = await store.load("note");
    expect(textsOf(reloaded!.doc)).toEqual(textsOf(saved.merge!.doc));
    expect(new Set(reloaded!.doc.blocks.map((block) => block.id)).size).toBe(4);
  });

  test("a version the store can't find is a conflict", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");
    expect((await failure(store.save("note", notes("alpha", "beta", "gamma edited"), "a".repeat(64)))).kind).toBe("conflict");
    expect((await failure(store.save("note", notes("alpha", "beta", "gamma edited"), "not a version"))).kind).toBe("conflict");
  });

  test("a document whose loaded file had no block ids is a conflict", async () => {
    const repo = newRepo();
    repo.write("plain.md", "One.\n\nTwo.\n");
    repo.git("add", "--", "plain.md");
    repo.git("commit", "--quiet", "-m", "Add plain");
    const store = storeFor(repo);
    const opened = await store.load("plain");
    editOutside(repo, "plain.md", "One.", "One, edited.");
    expect((await failure(store.save("plain", opened!.doc, opened!.version))).kind).toBe("conflict");
  });

  test("a restore replaces the document and never merges", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const first = await store.save("note", notes("alpha", "beta", "gamma"), null);
    const second = await store.save("note", notes("alpha", "beta", "gamma two"), first.version);
    const history = await store.listHistory("note");
    editOutside(repo, "note.md", "alpha", "alpha from a commit");
    expect((await failure(store.restore("note", history[1]!.commit, second.version))).kind).toBe("conflict");
  });
});

/** Every text run in the document, in order. */
function allTextsOf(doc: Doc): string[] {
  const found: string[] = [];
  const walk = (blocks: readonly Block[]): void => {
    for (const block of blocks) {
      for (const run of block.content ?? []) if ("text" in run) found.push(run.text);
      walk(block.children ?? []);
    }
  };
  walk(doc.blocks);
  return found;
}

/** The document with every text run that reads `from` reading `to`. */
function withText(doc: Doc, from: string, to: string): Doc {
  const change = (block: Block): Block => ({
    ...block,
    ...(block.content ? { content: block.content.map((run) => ("text" in run && run.text === from ? { ...run, text: to } : run)) } : {}),
    ...(block.children ? { children: block.children.map(change) } : {}),
  });
  return { blocks: doc.blocks.map(change) };
}

describe("a save after the file changed outside the editor, inside lists and tables", () => {
  const item = (id: string, text: string): Block => ({ id, type: "list_item", children: [para(`${id}p`, text)] });
  const shopping = (first: string, second: string, third: string): Doc => ({
    blocks: [para("intro", "Shopping"), { id: "l", type: "bullet_list", children: [item("i1", first), item("i2", second), item("i3", third)] }],
  });

  test("an item changed outside and another item changed in the editor merge as one commit", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("list", shopping("apples", "bread", "cheese"), null);
    editOutside(repo, "list.md", "apples", "green apples");

    const saved = await store.save("list", shopping("apples", "bread", "goat cheese"), version);
    expect(saved.merge?.conflicts).toEqual([]);
    expect(allTextsOf((await store.load("list"))!.doc)).toEqual(["Shopping", "green apples", "bread", "goat cheese"]);
    expect(repo.git("log", "--format=%s", "-n", "1")).toBe("Merge outside changes into list\n");
  });

  describe("an item typed into the file, which has no id yet", () => {
    const texts = (doc: Doc): string[] => doc.blocks.flatMap((block) => (block.children ? block.children.map((entry) => textsOf({ blocks: entry.children as Block[] })[0]!) : textsOf({ blocks: [block] })));
    const tasks: Doc = {
      blocks: [para("a", "alpha"), { id: "l", type: "task_list", children: ["one", "two"].map((text) => ({ id: text, type: "task_item", attrs: { checked: false }, children: [para(`${text}p`, text)] })) }],
    };
    /** A list with "milk" typed into the file, as the editor loaded it. */
    async function withMilk() {
      const repo = newRepo();
      const store = storeFor(repo);
      await store.save("note", tasks, null);
      const append = (line: string) => writeFileSync(join(repo.root, "note.md"), `${readFileSync(join(repo.root, "note.md"), "utf8").trimEnd()}\n${line}\n`);
      append("- [ ] milk");
      const loaded = (await store.load("note"))!;
      expect(texts(loaded.doc)).toEqual(["alpha", "one", "two", "milk"]);
      return { repo, store, append, loaded };
    }
    const editList = (doc: Doc, edit: (items: readonly Block[]) => Block[]): Doc => ({ blocks: [doc.blocks[0]!, { ...doc.blocks[1]!, children: edit(doc.blocks[1]!.children!) }] });

    test("has the same id each time the file is read", async () => {
      const { store, append, loaded } = await withMilk();
      expect((await store.load("note"))!.doc).toEqual(loaded.doc);
      append("- [ ] milk\n- [ ] eggs");
      const again = (await store.load("note"))!.doc;
      expect(again.blocks[1]!.children!.slice(0, 3)).toEqual(loaded.doc.blocks[1]!.children);
      expect(new Set(again.blocks[1]!.children!.map(({ id }) => id)).size).toBe(5);
    });

    test("is there once after a merge with an edit elsewhere", async () => {
      const { store, append, loaded } = await withMilk();
      append("- [ ] eggs");
      const saved = await store.save("note", { blocks: [para("a", "alpha edited"), loaded.doc.blocks[1]!] }, loaded.version);
      expect(saved.merge?.conflicts).toEqual([]);
      expect(texts((await store.load("note"))!.doc)).toEqual(["alpha edited", "one", "two", "milk", "eggs"]);
    });

    test("is there once, ticked, after it was ticked in the editor", async () => {
      const { repo, store, append, loaded } = await withMilk();
      append("- [ ] eggs");
      const ticked = editList(loaded.doc, (items) => [...items.slice(0, 2), { ...items[2]!, attrs: { checked: true } }]);
      await store.save("note", ticked, loaded.version);
      expect(texts((await store.load("note"))!.doc)).toEqual(["alpha", "one", "two", "milk", "eggs"]);
      expect(readFileSync(join(repo.root, "note.md"), "utf8")).toMatch(/\[x\] milk/);
    });

    test("stays deleted when the editor deleted it", async () => {
      const { repo, store, loaded } = await withMilk();
      editOutside(repo, "note.md", "alpha", "alpha outside", { commit: false });
      await store.save("note", editList(loaded.doc, (items) => items.slice(0, 2)), loaded.version);
      expect(texts((await store.load("note"))!.doc)).toEqual(["alpha outside", "one", "two"]);
    });

    test("a paragraph is saved once too, and stays deleted (#971)", async () => {
      const repo = newRepo();
      const store = storeFor(repo);
      await store.save("note", { blocks: [para("a", "alpha"), para("b", "beta")] }, null);
      const file = join(repo.root, "note.md");
      writeFileSync(file, `${readFileSync(file, "utf8").trimEnd()}\n\nTyped.\n\nTyped.\n`);
      const loaded = (await store.load("note"))!;
      editOutside(repo, "note.md", "beta", "beta outside", { commit: false });
      const kept = await store.save("note", { blocks: [para("a", "alpha edited"), ...loaded.doc.blocks.slice(1)] }, loaded.version);
      expect(kept.merge?.conflicts).toEqual([]);
      expect(texts((await store.load("note"))!.doc)).toEqual(["alpha edited", "beta outside", "Typed.", "Typed."]);

      writeFileSync(file, `${readFileSync(file, "utf8").trimEnd()}\n\nGone.\n`);
      const again = (await store.load("note"))!;
      editOutside(repo, "note.md", "beta outside", "beta again", { commit: false });
      await store.save("note", { blocks: again.doc.blocks.slice(0, -1) }, again.version);
      expect(texts((await store.load("note"))!.doc)).toEqual(["alpha edited", "beta again", "Typed.", "Typed."]);
    });

    describe("with the same text as another one", () => {
      /** Writes a file, loads it, changes it outside and saves an edit of what was loaded. */
      async function saveOver(before: string, outside: string, edit: (doc: Doc) => Doc) {
        const repo = newRepo();
        const store = storeFor(repo);
        const file = join(repo.root, "note.md");
        writeFileSync(file, before);
        const loaded = (await store.load("note"))!;
        writeFileSync(file, outside);
        const result = await store.save("note", edit(loaded.doc), loaded.version).then(() => "saved", (error: { kind: string }) => error.kind);
        return { result, text: readFileSync(file, "utf8"), texts: texts((await store.load("note"))!.doc) };
      }
      const tick = (list: number) => (doc: Doc): Doc => ({ blocks: doc.blocks.map((block, at) => (at === list ? { ...block, children: [{ ...block.children![0]!, attrs: { checked: true } }, ...block.children!.slice(1)] } : block)) });
      const log = "# Log <!-- b:a -->\n\n";
      const tuesday = "## Tuesday\n\n- [ ] standup\n- [ ] tue\n";

      test("is a conflict when each side removed one of two", async () => {
        const list = "- [ ] one <!-- b:l/i1/p1 -->\n- [ ] milk\n";
        const saved = await saveOver(`${log}${list}- [ ] milk\n`, `${log}${list}`, (doc) => editList(doc, (items) => [items[0]!, items[2]!]));
        expect(saved).toMatchObject({ result: "conflict", text: `${log}${list}` });
      });

      test("is a conflict when another one was added above it and it was ticked, reworded or added to", async () => {
        const outside = `${log}## Wednesday\n\n- [ ] standup\n- [ ] wed\n\n${tuesday}`;
        const addTo = (doc: Doc): Doc => ({ blocks: [...doc.blocks.slice(0, 2), { ...doc.blocks[2]!, children: [...doc.blocks[2]!.children!, { id: "new", type: "task_item", attrs: { checked: false }, children: [para("newp", "more")] }] }] });
        const addAfter = (doc: Doc): Doc => ({ blocks: [...doc.blocks, para("new", "after Tuesday")] });
        for (const edit of [tick(2), addTo, addAfter]) expect(await saveOver(`${log}${tuesday}`, outside, edit)).toMatchObject({ result: "conflict", text: outside });
        // Other blocks still merge.
        const title = await saveOver(`${log}${tuesday}`, outside, (doc) => ({ blocks: [para("a", "Journal"), ...doc.blocks.slice(1)] }));
        expect(title).toMatchObject({ result: "saved", texts: ["Journal", "Wednesday", "standup", "wed", "Tuesday", "standup", "tue"] });
      });

      describe("one saved before, the other typed later", () => {
        /** `first` is saved from the editor, so its ids are in the file; `second` is typed after it, and `change` made outside once that is loaded. */
        async function saveAfter(first: string, second: string, change: (file: string) => string, edit: (doc: Doc) => Doc) {
          const repo = newRepo();
          const store = storeFor(repo);
          const file = join(repo.root, "note.md");
          writeFileSync(file, first);
          const opened = (await store.load("note"))!;
          await store.save("note", { blocks: [{ ...opened.doc.blocks[0]!, content: [{ text: "Journal" }] }, ...opened.doc.blocks.slice(1)] }, opened.version);
          writeFileSync(file, readFileSync(file, "utf8") + second);
          const loaded = (await store.load("note"))!;
          const outside = change(readFileSync(file, "utf8"));
          writeFileSync(file, outside);
          const result = await store.save("note", edit(loaded.doc), loaded.version).then(() => "saved", (error: { kind: string }) => error.kind);
          return { result, isUntouched: readFileSync(file, "utf8") === outside, texts: texts((await store.load("note"))!.doc) };
        }
        const refused = { result: "conflict", isUntouched: true };
        const monday = `${log}## Monday\n\n- [ ] standup\n- [ ] mon\n`;
        const inList = (at: number, change: (items: readonly Block[]) => readonly Block[]) => (doc: Doc): Doc => ({ blocks: doc.blocks.map((block, index) => (index === at ? { ...block, children: change(block.children!) as Block[] } : block)) });
        const added: Block = { id: "new", type: "task_item", attrs: { checked: false }, children: [para("newp", "NEW")] };
        const typeAbove = (file: string): string => file.replace("- [ ] standup", "- [ ] first\n- [ ] standup");

        test("is a conflict when a line typed above the first took its list's id", async () => {
          expect(await saveAfter(monday, `\n${tuesday}`, typeAbove, inList(2, (items) => [...items, added]))).toMatchObject(refused);
          expect(await saveAfter(monday, `\n${tuesday}`, typeAbove, inList(2, (items) => items.slice(0, 1)))).toMatchObject(refused);
        });

        test("is a conflict when the first one's section was removed", async () => {
          const removeMonday = (file: string): string => file.slice(0, file.indexOf("## Monday")) + file.slice(file.indexOf("## Tuesday"));
          expect(await saveAfter(monday, `\n${tuesday}`, removeMonday, tick(2))).toMatchObject(refused);
        });

        test("is a conflict when the first one was removed", async () => {
          const removeMilk = (file: string): string => file.replace(/- \[ \] milk <.*\n/, "");
          const milk = `${log}- [ ] one <!-- b:l/i1/p1 -->\n- [ ] milk\n`;
          expect(await saveAfter(milk, "- [ ] milk\n", removeMilk, inList(1, (items) => [items[0]!, items[2]!]))).toMatchObject(refused);
          expect(await saveAfter(milk, "- [ ] milk\n", removeMilk, inList(1, (items) => [items[0]!, { ...items[1]!, attrs: { checked: true } }, items[2]!]))).toMatchObject(refused);
        });

        test("is a conflict when a section was copied above with its ids", async () => {
          const copyMonday = (file: string): string => file.replace("## Monday", `${file.slice(file.indexOf("## Monday"))}\n## Monday`);
          expect(await saveAfter(monday, "", copyMonday, tick(2))).toMatchObject(refused);
        });

        test("is a conflict when a section was deleted and a line was typed at the top of its list", async () => {
          const deleteTuesday = (doc: Doc): Doc => ({ blocks: doc.blocks.slice(0, 3) });
          const typeAtTop = (file: string): string => `${file.slice(0, file.indexOf("## Tuesday"))}${file.slice(file.indexOf("## Tuesday")).replace("- [ ] standup", "- [ ] first\n- [ ] standup")}`;
          expect(await saveAfter(`${monday}\n${tuesday}`, "", typeAtTop, deleteTuesday)).toMatchObject(refused);
          expect(await saveAfter(`${monday}\n${tuesday}`, "", (file) => file.replace("## Monday", "## Mon"), deleteTuesday)).toMatchObject({ result: "saved", texts: ["Journal", "Mon", "standup", "mon"] });
        });

        test("merges when every one was saved and a day is typed above", async () => {
          const typeDay = (file: string): string => file.replace("## Monday", "## Wednesday\n\n- [ ] standup\n- [ ] wed\n\n## Monday");
          const merged = await saveAfter(`${monday}\n${tuesday}`, "", typeDay, inList(4, (items) => [{ ...items[0]!, attrs: { checked: true } }, ...items.slice(1), added]));
          expect(merged).toMatchObject({ result: "saved", texts: ["Journal", "Wednesday", "standup", "wed", "Monday", "standup", "mon", "Tuesday", "standup", "tue", "NEW"] });
        });
      });

      test("merges while they are where they were", async () => {
        const monday = "## Monday\n\n- [ ] standup\n- [ ] mon\n";
        const saved = await saveOver(`${log}${tuesday}\n${monday}`, `${log}${tuesday}\n${monday}\nOutside.\n`, tick(2));
        expect(saved.result).toBe("saved");
        expect(saved.text.match(/\[x\] standup/g)).toHaveLength(1);
        expect(saved.text.indexOf("[x] standup")).toBeLessThan(saved.text.indexOf("Monday"));
        expect(saved.texts.at(-1)).toBe("Outside.");
      });
    });

    test("is a conflict when it was reworded in the file and ticked in the editor", async () => {
      const { repo, store, loaded } = await withMilk();
      editOutside(repo, "note.md", "milk", "oat milk", { commit: false });
      const ticked = editList(loaded.doc, (items) => [...items.slice(0, 2), { ...items[2]!, attrs: { checked: true } }]);
      expect((await failure(store.save("note", ticked, loaded.version))).kind).toBe("conflict");
    });
  });

  test("the same item changed on both sides is a conflict by default, and nothing is written", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("list", shopping("apples", "bread", "cheese"), null);
    editOutside(repo, "list.md", "bread", "rye bread");
    const before = readFileSync(join(repo.root, "list.md"), "utf8");

    const result = await failure(store.save("list", shopping("apples", "white bread", "cheese"), version));
    expect(result.kind).toBe("conflict");
    expect(readFileSync(join(repo.root, "list.md"), "utf8")).toBe(before);
  });

  test("a cell changed outside and another cell changed in the editor merge", async () => {
    const repo = newRepo();
    repo.write("table.md", "| Fruit | Colour |\n| --- | --- |\n| apple | green |\n| cherry | dark |\n");
    repo.git("add", "--", "table.md");
    repo.git("commit", "--quiet", "-m", "Add table");
    const store = storeFor(repo);
    const opened = await store.load("table");
    // The first save gives the table its block ids.
    const { version } = await store.save("table", opened!.doc, opened!.version);
    const loaded = await store.load("table");
    editOutside(repo, "table.md", "apple", "crab apple");

    const saved = await store.save("table", withText(loaded!.doc, "dark", "dark red"), version);
    expect(saved.merge?.conflicts).toEqual([]);
    expect(allTextsOf((await store.load("table"))!.doc)).toEqual(["Fruit", "Colour", "crab apple", "green", "cherry", "dark red"]);
  });
});

describe("the search for the text the editor loaded", () => {
  test("skips a past version of the file over the size cap", async () => {
    const repo = newRepo();
    const { version } = await storeFor(repo).save("note", notes("alpha", "beta", "gamma"), null);
    const loadedText = readFileSync(join(repo.root, "note.md"), "utf8");
    // A version bigger than git's output cap for one command (16 MiB), committed after the one the editor loaded.
    writeFileSync(join(repo.root, "note.md"), "x".repeat(17 * 1024 * 1024));
    repo.git("add", "--", "note.md");
    repo.git("commit", "--quiet", "-m", "A huge version");
    writeFileSync(join(repo.root, "note.md"), loadedText.replace("beta", "beta from a commit"));
    repo.git("add", "--", "note.md");
    repo.git("commit", "--quiet", "-m", "Back to notes");

    const saved = await storeFor(repo).save("note", notes("alpha edited", "beta", "gamma"), version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha edited", "beta from a commit", "gamma"]);
  });

  test("goes on to older versions when the newer ones fill git's output cap", async () => {
    const repo = newRepo();
    const limits = { maxFileBytes: 10 * 1024 * 1024 };
    const { version } = await storeFor(repo, { limits }).save("note", notes("alpha", "beta", "gamma"), null);
    const loadedText = readFileSync(join(repo.root, "note.md"), "utf8");
    // Two versions the store may read, but not with one command (16 MiB).
    for (const text of ["x".repeat(9 * 1024 * 1024), "y".repeat(9 * 1024 * 1024), loadedText.replace("beta", "beta from a commit")]) {
      writeFileSync(join(repo.root, "note.md"), text);
      repo.git("add", "--", "note.md");
      repo.git("commit", "--quiet", "-m", "Edit outside");
    }

    const saved = await storeFor(repo, { limits }).save("note", notes("alpha edited", "beta", "gamma"), version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha edited", "beta from a commit", "gamma"]);
  });

  test("goes past a commit that deleted the file, for a document id with spaces", async () => {
    const repo = newRepo();
    const { version } = await storeFor(repo).save("my notes", notes("alpha", "beta", "gamma"), null);
    const loadedText = readFileSync(join(repo.root, "my notes.md"), "utf8");
    repo.git("rm", "--quiet", "--", "my notes.md");
    repo.git("commit", "--quiet", "-m", "Delete the notes");
    writeFileSync(join(repo.root, "my notes.md"), loadedText.replace("beta", "beta from a commit"));
    repo.git("add", "--", "my notes.md");
    repo.git("commit", "--quiet", "-m", "Bring the notes back");

    const saved = await storeFor(repo).save("my notes", notes("alpha edited", "beta", "gamma"), version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha edited", "beta from a commit", "gamma"]);
  });
});

describe("merging into a file that was emptied outside the editor", () => {
  test("the editor's new block is all that is left, with no empty paragraph before it", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("note", { blocks: [para("a", "one"), para("b", "two")] }, null);
    editOutside(repo, "note.md", readFileSync(join(repo.root, "note.md"), "utf8"), "");
    await store.save("note", notes("one", "two", "three"), version);
    expect((await store.load("note"))!.doc).toEqual({ blocks: [para("c", "three")] });
  });

  test.each([["#\n", "heading"], ["```\n```\n", "code_block"]])("an empty block written there, %j, stays", async (written, type) => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("note", { blocks: [para("a", "one"), para("b", "two")] }, null);
    editOutside(repo, "note.md", readFileSync(join(repo.root, "note.md"), "utf8"), written);
    await store.save("note", notes("one", "two", "three"), version);
    expect((await store.load("note"))!.doc.blocks.map((block) => block.type)).toEqual([type, "paragraph"]);
  });

  test("with nothing new in the editor, the document is empty and can be opened", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("note", { blocks: [para("a", "one")] }, null);
    editOutside(repo, "note.md", readFileSync(join(repo.root, "note.md"), "utf8"), "");
    await store.save("note", { blocks: [para("a", "one")] }, version);
    expect((await store.load("note"))!.doc.blocks).toEqual([{ id: expect.any(String), type: "paragraph", content: [] }]);
  });
});

describe("merging is opt-in", () => {
  test("by default a stale save is a conflict, even when the outside edit and the editor's edit are in different blocks", async () => {
    const repo = newRepo();
    const store = storeFor(repo, { mergeOutsideEdits: false });
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");
    const before = readFileSync(join(repo.root, "note.md"), "utf8");

    expect((await failure(store.save("note", notes("alpha", "beta", "gamma from the editor"), version))).kind).toBe("conflict");
    expect(readFileSync(join(repo.root, "note.md"), "utf8")).toBe(before);
  });

  test("a client that adopts merge.doc keeps the outside edit through its next save", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");

    const merged = await store.save("note", notes("alpha", "beta", "gamma from the editor"), version);
    const adopted = merged.merge!.doc;
    const next: Doc = { blocks: adopted.blocks.map((block) => (block.id === "c" ? para("c", "gamma, edited again") : block)) };
    await store.save("note", next, merged.version);
    expect(textsOf((await store.load("note"))!.doc)).toEqual(["alpha from a commit", "beta", "gamma, edited again"]);
  });
});

describe("the editor's document is compared in the form a file gives", () => {
  test("an empty attrs and split text runs on a block nobody changed are no change", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");

    const ours: Doc = {
      blocks: [
        { id: "a", type: "paragraph", attrs: {}, content: [{ text: "alp" }, { text: "ha" }] },
        para("b", "beta"),
        para("c", "gamma from the editor"),
      ],
    };
    const saved = await store.save("note", ours, version);
    expect(saved.merge?.conflicts).toEqual([]);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha from a commit", "beta", "gamma from the editor"]);
  });
});
