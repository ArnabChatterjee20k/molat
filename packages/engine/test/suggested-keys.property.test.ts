// Delete, Backspace and typing one after another, the caret left where each key puts it. While
// suggesting, every key does what it does without: accepting gives the direct edit, and rejecting the original (#715).
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { contentLength, createEditor, defaultSchema, findBlockSuggestions, findSuggestions, textBlocks, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { render } from "./doc-text.ts";

const user: Actor = { kind: "user", id: "u1" };
const reviewer: Actor = { kind: "user", id: "reviewer" };

type Key = "deleteForward" | "deleteBackward" | "insertText" | "splitBlock";

function press(doc: Doc, at: { line: number; offset: number }, keys: readonly Key[], isSuggesting: boolean): Doc {
  const lines = doc.blocks.filter((block) => block.content);
  const line = lines[at.line % lines.length]!;
  const length = (line.content![0] as { text: string } | undefined)?.text.length ?? 0;
  const caret = { blockId: line.id, offset: at.offset % (length + 1) };
  const editor = createEditor({ doc, selection: { kind: "text", anchor: caret, head: caret }, actor: user, now: () => 0 });
  editor.run("setSuggesting", { on: isSuggesting });
  // At an edge of the document a key does nothing, in either mode.
  for (const key of keys) editor.run(key, key === "insertText" ? { text: "X" } : undefined);
  return editor.doc;
}

function resolve(doc: Doc, command: "acceptSuggestions" | "rejectSuggestions"): Doc {
  const suggestions = [...new Set([...findSuggestions(doc).map((found) => found.id), ...findBlockSuggestions(doc).map((found) => found.suggestion)])];
  if (suggestions.length === 0) return doc;
  const editor = createEditor({ doc, actor: reviewer });
  const result = editor.run(command, { suggestions });
  if (!result.ok) throw new Error(result.error.message);
  return editor.doc;
}

describe("keys pressed one after another while suggesting (property)", () => {
  it("accepting gives what the same keys do directly, and rejecting the original", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ text: fc.constantFrom("", "a", "bc", "def"), type: fc.constantFrom("paragraph", "paragraph", "heading") }), { minLength: 1, maxLength: 5 }),
        fc.record({ line: fc.nat(4), offset: fc.nat(3) }),
        fc.array(fc.constantFrom<Key>("deleteForward", "deleteForward", "deleteBackward", "deleteBackward", "insertText"), { minLength: 1, maxLength: 12 }),
        (lines, at, keys) => {
          const blocks = lines.map(({ text, type }, i): Block => ({ id: `b${i}`, type, ...(type === "heading" ? { attrs: { level: 1 } } : {}), content: text ? [{ text }] : [] }));
          const { doc } = createEditor({ doc: { blocks } });
          const suggested = press(doc, at, keys, true);
          expect(validateDoc(suggested, defaultSchema).ok).toBe(true);
          expect(resolve(suggested, "rejectSuggestions")).toEqual(doc);
          expect(render(resolve(suggested, "acceptSuggestions"))).toBe(render(press(doc, at, keys, false)));
        },
      ),
      { numRuns: propertyRuns() },
    );
  });

  const table: Block = { id: "table", type: "table", children: [{ id: "c1", type: "table_column" }, { id: "c2", type: "table_column" }, { id: "row", type: "table_row", children: ["one", "two"].map((text): Block => ({ id: `cell-${text}`, type: "table_cell", children: [{ id: text, type: "paragraph", content: [{ text }] }] })) }] };
  const cells = (doc: Doc) => render({ blocks: doc.blocks.filter(({ type }) => type === "table") });

  it("a table beside the lines is left alone when the same keys leave it alone directly", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("", "", "a", "bc"), { minLength: 1, maxLength: 3 }),
        fc.array(fc.constantFrom("", "", "a", "bc"), { minLength: 1, maxLength: 3 }),
        fc.record({ line: fc.nat(5), offset: fc.nat(3) }),
        fc.array(fc.constantFrom<Key>("deleteForward", "deleteForward", "deleteBackward", "deleteBackward", "insertText"), { minLength: 1, maxLength: 10 }),
        (before, after, at, keys) => {
          const line = (id: string) => (text: string, i: number): Block => ({ id: `${id}${i}`, type: "paragraph", content: text ? [{ text }] : [] });
          const { doc } = createEditor({ doc: { blocks: [...before.map(line("b")), table, ...after.map(line("z"))] } });
          const suggested = press(doc, at, keys, true);
          expect(resolve(suggested, "rejectSuggestions")).toEqual(doc);
          if (cells(press(doc, at, keys, false)) === cells(doc)) expect(cells(resolve(suggested, "acceptSuggestions"))).toBe(cells(doc));
        },
      ),
      { numRuns: propertyRuns() },
    );
  });

  it.each<[string, Block[], number, Key[]]>([
    ["Delete after joining an empty line stays before the table", [{ id: "a", type: "paragraph", content: [{ text: "ab" }] }, { id: "e", type: "paragraph", content: [] }, table], 2, ["deleteForward", "deleteForward", "deleteForward", "deleteForward", "insertText"]],
    ["Backspace after joining an empty line stays after the table", [table, { id: "e", type: "paragraph", content: [] }, { id: "a", type: "paragraph", content: [{ text: "ab" }] }], 0, ["deleteBackward", "deleteBackward", "deleteBackward", "deleteBackward"]],
    ["Enter after joining a list item starts a paragraph", [{ id: "a", type: "paragraph", content: [{ text: "ab" }] }, { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [{ id: "t", type: "paragraph", content: [{ text: "cd" }] }] }] }], 2, ["deleteForward", "deleteForward", "splitBlock"]],
    ["Enter after joining a code block starts a paragraph", [{ id: "a", type: "paragraph", content: [{ text: "ab" }] }, { id: "t", type: "code_block", content: [{ text: "cd" }] }], 2, ["deleteForward", "deleteForward", "splitBlock"]],
  ])("%s", (_, blocks, offset, keys) => {
    const { doc } = createEditor({ doc: { blocks } });
    const at = { line: doc.blocks.filter((block) => block.content).findIndex(({ id }) => id === "a"), offset };
    const suggested = press(doc, at, keys, true);
    expect(render(resolve(suggested, "acceptSuggestions"))).toBe(render(press(doc, at, keys, false)));
    expect(resolve(suggested, "rejectSuggestions")).toEqual(doc);
  });
});

describe("Enter in text joined while suggesting", () => {
  const line = (id: string, text: string, type = "paragraph"): Block => ({ id, type, ...(type === "heading" ? { attrs: { level: 2 } } : {}), content: text ? [{ text }] : [] });
  const item = (id: string, ...children: Block[]): Block => ({ id, type: "list_item", children });
  const list = (id: string, ...children: Block[]): Block => ({ id, type: "bullet_list", children });
  const quote = (...children: Block[]): Block => ({ id: "quote", type: "blockquote", children });
  const starts: Record<string, Block[]> = {
    "two list items": [list("l", item("i", line("a", "ab")), item("j", line("b", "cd")), item("k", line("c", "ef")))],
    "a list item and one with sub-items": [list("l", item("i", line("a", "ab")), item("j", line("b", "cd"), list("m", item("k", line("c", "ef")))))],
    "two lines of a list item": [list("l", item("i", line("a", "ab"), line("b", "cd")))],
    "a list item and a paragraph": [list("l", item("i", line("a", "ab"))), line("b", "cd")],
    "a paragraph and a list": [line("a", "ab"), list("l", item("i", line("b", "cd")), item("j", line("c", "ef")))],
    "a quote and a paragraph": [quote(line("a", "ab")), line("b", "cd")],
    "a quote's line and its one-letter last line": [quote(line("a", "ab"), line("b", "c"))],
    "a paragraph and code": [line("a", "ab"), line("b", "cd", "code_block")],
    "a heading and a paragraph": [line("a", "ab", "heading"), line("b", "cd")],
  };
  const keySets: Record<string, readonly (Key | number)[]> = {
    "at the join": ["splitBlock"],
    "after typing at the join": ["insertText", "splitBlock"],
    "after deleting a letter": ["deleteForward", "splitBlock"],
    "in the middle of the joined text, then typing": [1, "splitBlock", "insertText"],
    "at the end of the joined text, then typing": [2, "splitBlock", "insertText"],
    "twice": ["splitBlock", "splitBlock"],
    "at the join, then Backspace": ["splitBlock", "deleteBackward"],
    "in the middle of the joined text, then Backspace": [1, "splitBlock", "deleteBackward"],
  };
  /** Joins line b to line a, by Backspace or Delete, then presses the keys. A number puts the caret that far into what was line b. */
  const joinThen = (doc: Doc, join: Key, keys: readonly (Key | number)[], isSuggesting: boolean) => {
    const caret = join === "deleteBackward" ? { blockId: "b", offset: 0 } : { blockId: "a", offset: 2 };
    const editor = createEditor({ doc, selection: { kind: "text", anchor: caret, head: caret }, actor: user, now: () => 0 });
    editor.run("setSuggesting", { on: isSuggesting });
    for (const key of [join, ...keys]) {
      if (typeof key !== "number") {
        expect(editor.run(key, key === "insertText" ? { text: "X" } : undefined).ok, key).toBe(true);
        continue;
      }
      const joined = [...textBlocks(editor.doc)].find(({ id }) => id === "b");
      const point = joined ? { blockId: "b", offset: Math.min(key, contentLength(joined.content!)) } : { blockId: "a", offset: Math.min(2 + key, contentLength(textBlocks(editor.doc).next().value!.content!)) };
      expect(editor.apply({ ops: [], actor: user, selectionAfter: { kind: "text", anchor: point, head: point } }).ok).toBe(true);
    }
    return editor;
  };
  // Backspace at the start of a list item takes it out of its list instead.
  const cases = Object.keys(starts).flatMap((start) => (["deleteForward", ...(starts[start]!.some((block) => block.type === "bullet_list" && block.children!.some(({ children }) => children![0]!.id === "b")) ? [] : ["deleteBackward" as const])] as const).flatMap((join) => Object.keys(keySets).map((keys) => [start, join, keys] as const)));

  it.each(cases)("%s joined with %s, Enter %s: does what it does directly", (start, join, keys) => {
    const { doc } = createEditor({ doc: { blocks: starts[start]! } });
    const editor = joinThen(doc, join, keySets[keys]!, true);
    const suggested = editor.doc;
    expect(validateDoc(suggested, defaultSchema).ok).toBe(true);
    expect(render(resolve(suggested, "acceptSuggestions"))).toBe(render(joinThen(doc, join, keySets[keys]!, false).doc));
    expect(resolve(suggested, "rejectSuggestions")).toEqual(doc);
    while (editor.run("undo").ok);
    expect(editor.doc).toEqual(doc);
  });

  it("an empty item takes in the text joined to it, with the caret before that text", () => {
    const { doc } = createEditor({ doc: { blocks: [list("l", item("i", line("z", "ab")), item("j", line("a", "")), item("k", line("b", "fgh")))] } });
    const press = (isSuggesting: boolean) => {
      const caret = { blockId: "a", offset: 0 };
      const editor = createEditor({ doc, selection: { kind: "text", anchor: caret, head: caret }, actor: user, now: () => 0 });
      editor.run("setSuggesting", { on: isSuggesting });
      for (const key of ["deleteForward", "deleteBackward", "deleteForward"] as const) expect(editor.run(key).ok, key).toBe(true);
      return editor;
    };
    const editor = press(true);
    expect(render(resolve(editor.doc, "acceptSuggestions"))).toBe(render(press(false).doc));
    expect(resolve(editor.doc, "rejectSuggestions")).toEqual(doc);
    while (editor.run("undo").ok);
    expect(editor.doc).toEqual(doc);
  });

  it("keeps a comment in the text, and leaves text that someone else suggested to join", () => {
    const comment = { type: "comment", attrs: { thread: "t1" } };
    const { doc } = createEditor({ doc: { blocks: [line("a", "ab"), list("l", item("i", { id: "b", type: "paragraph", content: [{ text: "c" }, { text: "d", marks: [comment] }] }))] } });
    const accepted = resolve(joinThen(doc, "deleteForward", [1, "splitBlock"], true).doc, "acceptSuggestions");
    expect(accepted.blocks.map(({ content }) => content)).toEqual([[{ text: "abc" }], [{ text: "d", marks: [comment] }]]);

    const joined = joinThen(doc, "deleteForward", [], true).doc;
    const caret = { blockId: "b", offset: 1 };
    const other = createEditor({ doc: joined, selection: { kind: "text", anchor: caret, head: caret }, actor: { kind: "user", id: "u2" } });
    other.run("setSuggesting", { on: true });
    expect(other.run("splitBlock").ok).toBe(false);
    expect(other.doc).toEqual(joined);
  });

  it("takes time in line with how much was joined", () => {
    const lines = Array.from({ length: 3_000 }, (_, i): Block => ({ ...item(`i${i}`, line(`t${i}`, "ab")) }));
    const caret = { blockId: "t0", offset: 2 };
    const start = createEditor({ doc: { blocks: [list("l", ...lines)] }, selection: { kind: "text", anchor: caret, head: caret }, actor: user });
    start.run("setSuggesting", { on: true });
    const author = { kind: "user", id: "u1" } as const;
    const ops = lines.slice(1).map((_, i) => ({ type: "set_block" as const, blockId: `t${i + 1}`, suggestion: { kind: "join" as const, suggestion: "s1", author } }));
    const { doc } = start;
    const joined = createEditor({ doc, actor: user });
    expect(joined.apply({ ops, actor: user }).ok).toBe(true);
    const enter = () => {
      const at = { blockId: "t1500", offset: 1 };
      const editor = createEditor({ doc: joined.doc, selection: { kind: "text", anchor: at, head: at }, actor: user });
      editor.run("setSuggesting", { on: true });
      expect(editor.run("splitBlock").ok).toBe(true);
    };
    expect(timeFastest(enter).ms).toBeLessThan(timeBudgetMs());
  });
});
