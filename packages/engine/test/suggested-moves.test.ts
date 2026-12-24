// Suggested moves (#543): both parts of a move resolve together, and what happens when one is gone.
import { describe, expect, it } from "vitest";
import { createEditor, findBlock, findBlockSuggestions, findPlace, findSuggestions, readDoc, runAgentEdit, createState, defaultSchema, searchDoc, textBlocks, topLevelHash, validateDoc, withoutFormerPlaces } from "../src/index.ts";
import type { Actor, Block, Doc, Editor, Operation } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { render } from "./doc-text.ts";

const user: Actor = { kind: "user", id: "u1" };
const other: Actor = { kind: "user", id: "u2" };
const reviewer: Actor = { kind: "user", id: "reviewer" };

const p = (id: string, text = id): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const quote = (id: string, ...children: Block[]): Block => ({ id, type: "blockquote", children });
const original = (): Doc => ({ blocks: [p("a"), quote("q", p("b"), p("c")), p("d"), p("e")] });

function expectOk(result: { ok: boolean; error?: { code: string; message: string } }): void {
  if (!result.ok) throw new Error(`${result.error?.code}: ${result.error?.message}`);
}

const move = (blockId: string, parentId: string | null, index: number): Operation => ({ type: "move_block", blockId, parentId, index });

/** The document after `ops`, suggested by `actor`. */
function suggest(doc: Doc, ops: Operation[], actor: Actor = user): Doc {
  const editor = createEditor({ doc, actor, now: () => 0 });
  expectOk(editor.run("setSuggesting", { on: true }));
  expectOk(editor.apply({ ops, actor }));
  return valid(editor.doc);
}

/** The document after `ops`, made directly by someone who isn't suggesting. */
function edit(doc: Doc, ops: Operation[]): Doc {
  const editor = createEditor({ doc, actor: other });
  expectOk(editor.apply({ ops, actor: other }));
  return valid(editor.doc);
}

function valid(doc: Doc): Doc {
  expect(validateDoc(doc, defaultSchema).ok).toBe(true);
  return doc;
}

const idsOf = (doc: Doc) => [...new Set([...findBlockSuggestions(doc).map((found) => found.suggestion), ...findSuggestions(doc).map((found) => found.id)])];

function resolve(doc: Doc, command: "acceptSuggestion" | "rejectSuggestion" | "acceptSuggestions" | "rejectSuggestions", ids = idsOf(doc)): Doc {
  const editor = createEditor({ doc, actor: reviewer });
  expectOk(editor.run(command, command.endsWith("s") ? { suggestions: ids } : { suggestion: ids[0]! }));
  return valid(editor.doc);
}

/** The id of the block that keeps the former place of `id`. */
const placeOf = (doc: Doc, id: string) => findBlockSuggestions(doc).find((found) => found.moved === id)!.blockId;
const texts = (doc: Doc) => [...textBlocks(doc)].map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")).sort();

describe("a suggested move", () => {
  it("has two parts with one suggestion id and one author, which accept and reject always resolve together", () => {
    const doc = suggest(original(), [move("b", null, 3)]);
    const found = findBlockSuggestions(doc);
    const spot = placeOf(doc, "b");
    expect(found.map(({ blockId, kind }) => [blockId, kind])).toEqual([[spot, "remove"], ["b", "move"]]);
    expect(new Set(found.map((part) => part.suggestion)).size).toBe(1);
    expect(found.map((part) => part.author)).toEqual([user, user]);
    expect(found[1]!.from).toBe(spot);
    expect(findPlace(doc, spot)).toEqual({ parentId: "q", index: 0 });
    for (const command of ["acceptSuggestion", "acceptSuggestions"] as const) expect(resolve(doc, command)).toEqual(edit(original(), [move("b", null, 3)]));
    for (const command of ["rejectSuggestion", "rejectSuggestions"] as const) expect(resolve(doc, command)).toEqual(original());
  });

  it("takes the quote it empties with it when accepted, and gives it back when rejected", () => {
    const doc = suggest(original(), [move("b", null, 0), move("c", null, 1)]);
    expect(findBlock(doc, "q")).toBeDefined();
    expect(resolve(doc, "acceptSuggestions").blocks.map((block) => block.id)).toEqual(["b", "c", "a", "d", "e"]);
    expect(resolve(doc, "rejectSuggestions")).toEqual(original());
  });

  it("moved on by its author stays one suggestion, and moved back is none", () => {
    const once = suggest(original(), [move("b", null, 3)]);
    const twice = suggest(once, [move("b", null, 0)]);
    expect(findBlockSuggestions(twice)).toHaveLength(2);
    expect(resolve(twice, "rejectSuggestions")).toEqual(original());
    expect(suggest(twice, [move("b", "q", 0)])).toEqual(original());
  });
});

describe("a suggested move with a part gone", () => {
  const cases: [string, (doc: Doc) => Operation[]][] = [
    ["the former place was removed", (doc) => [{ type: "remove_block", blockId: placeOf(doc, "b") }]],
    ["the container of the former place was removed", () => [{ type: "remove_block", blockId: "q" }]],
    ["the moved block was removed", () => [{ type: "remove_block", blockId: "b" }]],
    ["the moved block was moved on", () => [move("b", null, 0)]],
    ["the former place was moved", (doc) => [move(placeOf(doc, "b"), null, 0)]],
    ["the moved block's suggestion was cleared", () => [{ type: "set_block", blockId: "b", suggestion: null }]],
  ];
  for (const [name, ops] of cases) {
    it(`${name}: accept and reject leave no part behind and lose no text`, () => {
      const suggested = suggest(original(), [move("b", null, 3)]);
      const doc = edit(suggested, ops(suggested));
      const before = texts(doc).filter((text) => text !== "");
      for (const command of ["acceptSuggestion", "rejectSuggestion", "acceptSuggestions", "rejectSuggestions"] as const) {
        const resolved = resolve(doc, command);
        expect(findBlockSuggestions(resolved), command).toEqual([]);
        expect(texts(resolved), command).toEqual(before);
      }
    });
  }

  it("goes back to its place when it was moved on by someone else", () => {
    const doc = edit(suggest(original(), [move("b", null, 3)]), [move("b", null, 0)]);
    expect(resolve(doc, "rejectSuggestion")).toEqual(original());
  });

  it("rejecting the new list item it was moved into keeps it, though its former place is gone", () => {
    const list: Doc = { blocks: [p("a"), { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [p("x")] }] }, p("z")] };
    const item: Block = { id: "n", type: "list_item", children: [p("new")] };
    const inserted = suggest(list, [{ type: "insert_block", parentId: "l", index: 1, block: item }]);
    const suggested = suggest(inserted, [move("a", "n", 0)]);
    const doc = edit(suggested, [{ type: "remove_block", blockId: placeOf(suggested, "a") }]);
    const id = findBlock(doc, "n")!.suggestion!.suggestion;
    const resolved = resolve(doc, "rejectSuggestion", [id]);
    expect(texts(resolved)).toEqual(["a", "x", "z"]);
    expect(findPlace(resolved, "a")!.parentId).toBe(null);
  });

  it("keeps text someone typed in the former place, and shows it to readers", () => {
    const suggested = suggest(original(), [move("b", null, 3)]);
    const doc = edit(suggested, [{ type: "insert_inline", blockId: placeOf(suggested, "b"), offset: 0, inlines: [{ text: "typed" }] }]);
    expect(withoutFormerPlaces(doc)).toBe(doc);
    expect(render(resolve(doc, "acceptSuggestion"))).toBe("<p>a</p><bq><p>typed</p><p>c</p></bq><p>d</p><p>b</p><p>e</p>");
    expect(render(resolve(doc, "rejectSuggestion"))).toBe("<p>a</p><bq><p>b</p><p>typed</p><p>c</p></bq><p>d</p><p>e</p>");
  });
});

describe("moves that meet", () => {
  it("two people moving the same block: the second is refused while the first is pending, and both can be made without a loss", () => {
    const first = suggest(original(), [move("b", null, 3)]);
    const second = createEditor({ doc: first, actor: other });
    expectOk(second.run("setSuggesting", { on: true }));
    expect(second.apply({ ops: [move("b", null, 0)], actor: other })).toMatchObject({ ok: false, error: { code: "suggestion_unsupported" } });
    expect(second.doc).toEqual(first);
    // Made at the same time and synced: the block has one place and one suggestion, and the other's former place is left over.
    const b = findBlock(first, "b")!;
    const both: Doc = { blocks: [...first.blocks, { ...p("late", ""), suggestion: { kind: "remove", suggestion: "s2", author: { ...other }, moved: "b" } }] };
    expect(findBlock(both, "b")).toBe(b);
    for (const ids of [idsOf(both), [...idsOf(both)].reverse()]) {
      for (const accept of [true, false]) {
        let doc = both;
        for (const id of ids) doc = resolve(doc, accept ? "acceptSuggestion" : "rejectSuggestion", [id]);
        expect(doc).toEqual(accept ? edit(original(), [move("b", null, 3)]) : original());
      }
    }
  });

  it("a move inside a moved container", () => {
    const wide: Doc = { blocks: [p("a"), quote("q", p("b"), p("c"), p("x")), p("d")] };
    for (const ops of [
      [[move("q", null, 0)], [move("x", "q", 0)]],
      [[move("x", "q", 0)], [move("q", null, 0)]],
      [[move("x", null, 3)], [move("q", null, 0)]],
    ]) {
      const doc = ops.reduce((current, step) => suggest(current, step), wide);
      const direct = ops.reduce((current, step) => edit(current, step), wide);
      const [one, two] = idsOf(doc) as [string, string];
      for (const [first, second] of [[one, two], [two, one]] as const) {
        expect(resolve(resolve(doc, "rejectSuggestion", [first]), "rejectSuggestion", [second])).toEqual(wide);
        expect(resolve(resolve(doc, "acceptSuggestion", [first]), "acceptSuggestion", [second])).toEqual(direct);
        valid(resolve(resolve(doc, "acceptSuggestion", [first]), "rejectSuggestion", [second]));
      }
      expect(resolve(doc, "rejectSuggestions")).toEqual(wide);
      expect(resolve(doc, "acceptSuggestions")).toEqual(direct);
    }
  });
});

describe("what an agent reads of a document with a suggested move", () => {
  const doc = suggest(original(), [move("b", null, 3), move("c", null, 4)]);
  const run = (request: Record<string, unknown>) => runAgentEdit(createState({ schema: defaultSchema, doc }), request, { kind: "agent", id: "helper" });

  it("has each block once, and no empty blocks", () => {
    const read = readDoc(doc);
    if (!read.ok) throw new Error(read.error.message);
    expect(read.value.blocks.map(({ id, index, parentId }) => [id, index, parentId])).toEqual([["a", 0, null], ["d", 1, null], ["b", 2, null], ["c", 3, null], ["e", 4, null]]);
    expect(read.value.blocks.find((block) => block.id === "b")!.suggestion).toMatchObject({ kind: "move" });
    const byId = readDoc(doc, { blockIds: ["d", "e"] });
    if (!byId.ok) throw new Error(byId.error.message);
    expect(byId.value.blocks.map((block) => block.index)).toEqual([1, 4]);
    const paged = readDoc(doc, { after: "a", limit: 2 });
    if (!paged.ok) throw new Error(paged.error.message);
    expect(paged.value.blocks.map(({ id, index }) => [id, index])).toEqual([["d", 1], ["b", 2]]);
    const found = searchDoc(doc, { query: "b" });
    expect(found.ok && found.value.hits.map((hit) => hit.blockId)).toEqual(["b"]);
  });

  it("an index it gives counts the blocks it can read, also after earlier ops of the same patch", () => {
    const inserted = run({ kind: "insert", at: { parentId: null, index: 1 }, blocks: [{ id: "n", type: "paragraph", content: [] }], expectedBlocks: { $root: topLevelHash(doc) } });
    if (!inserted.ok) throw new Error(inserted.error.message);
    const order = withoutFormerPlaces(inserted.value.state.doc).blocks.map((block) => block.id);
    expect(order).toEqual(["a", "n", "d", "b", "c", "e"]);
    const patched = run({
      kind: "patch",
      ops: [
        { type: "insert_block", parentId: null, index: 1, block: { id: "n", type: "paragraph", content: [] } },
        { type: "insert_block", parentId: null, index: 6, block: { id: "m", type: "paragraph", content: [] } },
      ],
      expectedBlocks: { $root: topLevelHash(doc) },
    });
    if (!patched.ok) throw new Error(patched.error.message);
    expect(withoutFormerPlaces(patched.value.state.doc).blocks.map((block) => block.id)).toEqual(["a", "n", "d", "b", "c", "e", "m"]);
  });
});

it("moving 1,000 blocks in one edit, and resolving them, takes time in line with the document", () => {
  const count = 1000;
  const doc: Doc = { blocks: [quote("q", ...Array.from({ length: count }, (_, i) => p(`b${i}`))), p("z")] };
  const ops = Array.from({ length: count }, (_, i) => move(`b${i}`, null, i));
  const make = (): Editor => {
    const editor = createEditor({ doc, actor: user, now: () => 0 });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.apply({ ops, actor: user }));
    return editor;
  };
  const suggested = make().doc;
  expect(timeFastest(make).ms).toBeLessThan(timeBudgetMs());
  expect(timeFastest(() => resolve(suggested, "rejectSuggestions")).ms).toBeLessThan(timeBudgetMs());
  expect(resolve(suggested, "rejectSuggestions")).toEqual(doc);
});

describe("rejecting keeps the text a suggestion did not add", () => {
  const wrap = (doc: Doc, blockId: string, command: "toggleContainer" | "toggleList", type: string): Doc => {
    const editor = createEditor({ doc, actor: user, now: () => 0, selection: { kind: "text", anchor: { blockId, offset: 0 }, head: { blockId, offset: 0 } } });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run(command, { type }));
    return valid(editor.doc);
  };
  const direct = (doc: Doc, blockId: string, offset: number, command: string, args?: Record<string, unknown>): Doc => {
    const editor = createEditor({ doc, actor: other, selection: { kind: "text", anchor: { blockId, offset }, head: { blockId, offset } } });
    expectOk(editor.run(command, args));
    return valid(editor.doc);
  };
  const shape = (doc: Doc) => doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));

  for (const [command, type] of [["toggleContainer", "blockquote"], ["toggleList", "bullet_list"]] as const) {
    it(`Enter pressed directly in a paragraph suggested to go in a new ${type}: both halves come out, in order`, () => {
      const doc = direct(wrap({ blocks: [p("a", "hello world"), p("z")] }, "a", command, type), "a", 5, "splitBlock");
      expect(shape(resolve(doc, "rejectSuggestions"))).toEqual(["hello", " world", "z"]);
      expect(texts(resolve(doc, "acceptSuggestions"))).toEqual([" world", "hello", "z"]);
    });
  }

  it("a quote moved into a new one and taken apart directly: its paragraphs come out", () => {
    const nested = suggest({ blocks: [quote("q", p("a"), p("b")), p("z")] }, [{ type: "insert_block", parentId: null, index: 1, block: quote("new", p("n", "new")) }, move("q", "new", 1)]);
    const doc = edit(nested, [move("a", "new", 1), move("b", "new", 2), { type: "remove_block", blockId: "q" }]);
    expect(shape(resolve(doc, "rejectSuggestions")).filter(Boolean)).toEqual(["a", "b", "z"]);
  });

  it("text typed directly in a suggested new paragraph stays, and only the suggested text around it goes", () => {
    for (const block of [p("n", "suggested"), quote("new", p("n", "suggested"), p("m", "more"))]) {
      const suggested = suggest({ blocks: [p("a")] }, [{ type: "insert_block", parentId: null, index: 1, block }]);
      const doc = direct(suggested, "n", 3, "insertText", { text: "KEPT" });
      expect(shape(resolve(doc, "rejectSuggestions"))).toEqual(["a", "KEPT"]);
      expect(texts(resolve(doc, "acceptSuggestions"))).toEqual(["a", ...(block.children ? ["more"] : []), "sugKEPTgested"]);
    }
  });

  it("text someone else suggested in a new quote stays a suggestion of theirs", () => {
    const suggested = suggest({ blocks: [p("a")] }, [{ type: "insert_block", parentId: null, index: 1, block: quote("new", p("n", "suggested")) }]);
    const doc = suggest(suggested, [{ type: "insert_inline", blockId: "n", offset: 3, inlines: [{ text: "THEIRS" }] }], other);
    const [first] = idsOf(doc);
    const left = resolve(doc, "rejectSuggestions", [first!]);
    expect(shape(left)).toEqual(["a", "THEIRS"]);
    expect(shape(resolve(left, "rejectSuggestions"))).toEqual(["a"]);
    expect(shape(resolve(left, "acceptSuggestions"))).toEqual(["a", "THEIRS"]);
  });

  it("a block whose move was replaced by another suggestion on it goes back to its former place", () => {
    const wrapped = wrap({ blocks: [p("a"), p("b"), p("z")] }, "b", "toggleContainer", "blockquote");
    // As two people's concurrent suggestions arrive: the block holds one of them.
    const replace = (suggestion: Block["suggestion"] | null) => edit(wrapped, [{ type: "set_block", blockId: "b", suggestion: suggestion ?? null }]);
    const change = { suggestion: "s2", author: other } as const;
    for (const suggestion of [{ kind: "set", ...change, previous: { blockType: "heading", attrs: { level: 1 } } }, { kind: "join", ...change }, { kind: "remove", ...change }, null] as const) {
      const doc = replace(suggestion);
      expect(resolve(doc, "rejectSuggestions").blocks.map((block) => block.id), suggestion?.kind).toEqual(["a", "b", "z"]);
      for (const ids of [idsOf(doc), idsOf(doc).reverse()]) {
        const oneByOne = ids.reduce((current, id) => resolve(current, "rejectSuggestions", [id]), doc);
        expect(oneByOne.blocks.map((block) => block.id), suggestion?.kind).toEqual(["a", "b", "z"]);
      }
    }
  });

  it("an image that says it keeps a former place is content like any other", () => {
    const image: Block = { id: "i", type: "image", attrs: { src: "https://example.com/a.png" }, suggestion: { kind: "remove", suggestion: "s1", author: other, moved: "a" } };
    const doc: Doc = { blocks: [p("a"), image, p("z")] };
    expect(withoutFormerPlaces(doc)).toBe(doc);
    for (const command of ["acceptSuggestions", "rejectSuggestions"] as const) expect(resolve(doc, command).blocks.map((block) => block.id)).toEqual(["a", "i", "z"]);
  });

  it("what someone typed directly in a suggested new table comes out as paragraphs in reading order, and nothing else is left", () => {
    const { doc } = parsed();
    const cells = [...textBlocks(doc)].slice(1, -1).map((block) => block.id);
    expect(cells).toHaveLength(4);
    const typed = direct(direct(doc, cells[2]!, 0, "insertText", { text: "third" }), cells[0]!, 0, "insertText", { text: "first" });
    expect(shape(resolve(typed, "rejectSuggestions"))).toEqual(["a", "first", "third", "z"]);
    expect(resolve(typed, "rejectSuggestions").blocks.map((block) => block.type)).toEqual(["paragraph", "paragraph", "paragraph", "paragraph"]);
    // An empty line made there directly has nothing to keep.
    expect(resolve(direct(doc, cells[0]!, 0, "splitBlock"), "rejectSuggestions")).toEqual({ blocks: [p("a"), p("z")] });
    expect(resolve(doc, "rejectSuggestions")).toEqual({ blocks: [p("a"), p("z")] });
  });

  it("text someone inserted with an op in a suggested new table stays when that suggestion is rejected on its own", () => {
    const { doc, suggestion } = parsed();
    const cell = [...textBlocks(doc)][1]!.id;
    const left = resolve(edit(doc, [{ type: "insert_inline", blockId: cell, offset: 0, inlines: [{ text: "Bob's words" }] }]), "rejectSuggestion", [suggestion]);
    expect(shape(left)).toEqual(["a", "Bob's words", "z"]);
  });

  /** "a" and "z" with a 2x2 table suggested between them. */
  function parsed(): { doc: Doc; suggestion: string } {
    const editor = createEditor({ doc: { blocks: [p("a"), p("z")] }, actor: user, now: () => 0, selection: { kind: "text", anchor: { blockId: "a", offset: 1 }, head: { blockId: "a", offset: 1 } } });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run("insertTable", { rows: 2, columns: 2 }));
    return { doc: valid(editor.doc), suggestion: editor.doc.blocks.find((block) => block.type === "table")!.suggestion!.suggestion };
  }

  it("a paragraph put directly in a new list inside a new quote stays when both are rejected", () => {
    const inner: Block = { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [p("n", "new")] }] };
    const doc = suggest({ blocks: [p("a")] }, [{ type: "insert_block", parentId: null, index: 1, block: quote("new", inner) }]);
    const typed = edit(doc, [{ type: "insert_block", parentId: "i", index: 0, block: p("k", "kept") }]);
    expect(resolve(typed, "rejectSuggestions")).toEqual({ blocks: [p("a"), p("k", "kept")] });
  });

  describe("someone else's suggested Enter in a line that a suggestion put in nested new blocks", () => {
    const quoted = ["toggleContainer", { type: "blockquote" }] as const;
    const listed = ["toggleList", { type: "bullet_list" }] as const;
    const before = (): Doc => ({ blocks: [p("b", "t1"), p("z")] });
    /** The line with these put around it by one suggestion, in a suggested new table or not. */
    const wrapped = (commands: readonly (typeof quoted | typeof listed)[], inTable: boolean): Doc => {
      const editor = createEditor({ doc: before(), actor: user, now: () => 0, selection: { kind: "text", anchor: { blockId: "b", offset: 0 }, head: { blockId: "b", offset: 0 } } });
      expectOk(editor.run("setSuggesting", { on: true }));
      if (inTable) {
        const table: Block = { id: "t", type: "table", children: [{ id: "row", type: "table_row", children: [{ id: "cell", type: "table_cell", children: [p("in", "")] }] }] };
        expectOk(editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: table }, move("b", "cell", 1)], actor: user }));
      }
      for (const [command, args] of commands) expectOk(editor.run(command, args));
      return valid(editor.doc);
    };
    const idsBy = (doc: Doc, actor: Actor) => [...new Set(findBlockSuggestions(doc).filter((found) => (found.author as Actor).id === actor.id).map((found) => found.suggestion))];
    const readable = (doc: Doc) => [...textBlocks(doc)].map((block) => block.content!.map((inline) => ("text" in inline ? inline.text : "")).join("")).filter((text) => text !== "");
    const characters = (doc: Doc) => readable(doc).join("").split("").sort().join("");
    const rejectEach = (doc: Doc, actor: Actor) => idsBy(doc, actor).reduce((left, id) => (findBlockSuggestions(left).some((found) => found.suggestion === id) ? resolve(left, "rejectSuggestion", [id]) : left), doc);

    for (const [name, commands] of [
      ["a quote, then a list", [quoted, listed]],
      ["a list, then a quote", [listed, quoted]],
      ["a quote, a list and a quote", [quoted, listed, quoted]],
      ["a list, a quote and a list", [listed, quoted, listed]],
      ["two quotes and a list", [quoted, quoted, listed]],
      ["a list", [listed]],
    ] as const) {
      for (const inTable of [false, true]) {
        it(`${name}${inTable ? ", in a new table" : ""}: rejecting those keeps the text, whichever is resolved first`, () => {
          for (const offset of [0, 1, 2]) {
            const split = createEditor({ doc: wrapped(commands, inTable), actor: other, now: () => 0, selection: { kind: "text", anchor: { blockId: "b", offset }, head: { blockId: "b", offset } } });
            expectOk(split.run("setSuggesting", { on: true }));
            expectOk(split.run("splitBlock"));
            const both = valid(split.doc);
            const lines = ["t1".slice(0, offset), "t1".slice(offset), "z"].filter((text) => text !== "");

            const alone = rejectEach(both, user);
            expect(idsBy(alone, user)).toEqual([]);
            expect(characters(alone), `at ${offset}`).toBe("1tz");
            expect(idsOf(alone).length === 0 ? alone : resolve(alone, "rejectSuggestions")).toEqual(before());
            if (findBlockSuggestions(both).some((found) => found.kind === "insert" && (found.author as Actor).id === other.id && findBlock(both, found.blockId)!.type === "list_item")) {
              // A suggested item needs its list, which stays where it is: the line may go back to a place after it.
              expect(readable(alone).sort(), `at ${offset}`).toEqual([...lines].sort());
              expect(idsBy(alone, other)).toEqual(idsBy(both, other));
              expect(readable(resolve(alone, "acceptSuggestions")).sort()).toEqual([...lines].sort());
            }

            expect(rejectEach(rejectEach(both, other), user)).toEqual(before());
            // Accepting it first waits for the new blocks around it, or it stays when they are rejected.
            const reviewing = createEditor({ doc: both, actor: reviewer });
            const accepted = reviewing.run("acceptSuggestion", { suggestion: idsBy(both, other)[0]! });
            if (!accepted.ok) expect(accepted.error.code).toBe("command_not_applicable");
            expect(readable(reviewing.doc)).toEqual(readable(both));
            expect(characters(rejectEach(valid(reviewing.doc), user)), `at ${offset}, accepted first: ${accepted.ok}`).toBe("1tz");
          }
        });
      }
    }
  });

  it("a list kept for someone else's item leaves the new quote around it, and what is new in it goes", () => {
    const at = (doc: Doc, actor: Actor, ...edits: (readonly [string, Record<string, unknown>?])[]): Doc => {
      const editor = createEditor({ doc, actor, now: () => 0, selection: { kind: "text", anchor: { blockId: "b", offset: 1 }, head: { blockId: "b", offset: 1 } } });
      expectOk(editor.run("setSuggesting", { on: true }));
      for (const [command, args] of edits) expectOk(editor.run(command, args));
      return valid(editor.doc);
    };
    const wrapped = at({ blocks: [p("b", "t1"), p("z")] }, user, ["toggleContainer", { type: "blockquote" }], ["toggleList", { type: "bullet_list" }]);
    const own = findBlockSuggestions(wrapped)[0]!.suggestion;
    const item = [...findBlock(wrapped, wrapped.blocks[0]!.id)!.children![0]!.children!][0]!.id;
    const added = suggest(wrapped, [{ type: "insert_block", parentId: item, index: 0, block: p("n", "new") }]);
    const both = at(added, other, ["splitBlock"]);
    const mine = [...new Set(findBlockSuggestions(both).filter((found) => (found.author as Actor).id === user.id).map((found) => found.suggestion))];
    expect(mine).toContain(own);
    const left = resolve(both, "rejectSuggestions", mine);
    expect(left.blocks.map((block) => block.type)).toEqual(["bullet_list", "paragraph", "paragraph"]);
    expect(texts(left)).toEqual(["1", "t", "z"]);
    expect(findBlockSuggestions(left).every((found) => (found.author as Actor).id === other.id)).toBe(true);
    expect(resolve(left, "rejectSuggestions")).toEqual({ blocks: [p("b", "t1"), p("z")] });
  });

  it("no text is joined into a former place, by a key, a range delete or an op; an empty line is", () => {
    const doc = suggest({ blocks: [p("a", "ab"), p("tail"), p("z")] }, [{ type: "insert_block", parentId: null, index: 0, block: quote("new", p("n", "new")) }, move("a", "new", 1)]);
    const spot = placeOf(doc, "a");
    const refused = (from: string, offset: number, to: string, toOffset: number, command: string) => {
      const editor = createEditor({ doc, actor: other, selection: { kind: "text", anchor: { blockId: from, offset }, head: { blockId: to, offset: toOffset } } });
      expect(editor.run(command), command).toMatchObject({ ok: false, error: { code: "suggestion_unsupported", message: expect.stringContaining("former place") } });
      expect(editor.doc).toEqual(doc);
    };
    refused("tail", 0, "tail", 0, "joinBackward");
    refused("tail", 0, "tail", 0, "deleteBackward");
    refused(spot, 0, spot, 0, "joinForward");
    refused(spot, 0, spot, 0, "deleteForward");
    refused(spot, 0, "tail", 2, "deleteSelection");
    const editor = createEditor({ doc, actor: other });
    expect(editor.apply({ ops: [{ type: "merge_block", blockId: "tail", intoBlockId: spot }], actor: other })).toMatchObject({ ok: false, error: { code: "suggestion_unsupported" } });
    // Deleting across it is no join into it.
    expect(texts(direct(doc, "z", 0, "joinBackward"))).toContain("tailz");
    const split = edit(doc, [{ type: "split_block", blockId: spot, offset: 0, newBlockId: "line" }]);
    expect(findBlock(direct(split, "line", 0, "joinBackward"), "line")).toBeUndefined();
  });
});

it("refuses to copy text whose lines are all suggested for removal, instead of throwing", () => {
  const p = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });
  const editor = createEditor({ doc: { blocks: [p("a", "one"), p("b", "two")] }, now: () => 0 });
  editor.run("setSuggesting", { on: true });
  expect(editor.apply({ ops: [{ type: "remove_block", blockId: "a" }], actor: editor.actor }).ok).toBe(true);
  expect(editor.doc.blocks[0]!.suggestion?.kind).toBe("remove");
  const before = editor.doc;
  const copy = editor.run("moveContent", { anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: 3 }, to: { blockId: "b", offset: 1 }, isCopy: true });
  expect(copy).toMatchObject({ ok: false, error: { code: "command_not_applicable" } });
  expect(editor.doc).toBe(before);
});
