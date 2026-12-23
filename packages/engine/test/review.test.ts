import { describe, expect, it } from "vitest";
import { createEditor, createState, findCommentThreads, findSuggestions, normalizeDoc, runCommand, undo, validateDoc, defaultSchema, contentText } from "../src/index.ts";
import type { Actor, Block, Doc, EditorState, Inline, Mark, Selection } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

const user: Actor = { kind: "user", id: "u1" };
const agent: Actor = { kind: "agent", id: "writer", model: "m1", runId: "run-7" };

const ins = (suggestion: string, author: Actor = agent): Mark => ({ type: "insertion", attrs: { suggestion, author: { ...author } } });
const del = (suggestion: string, author: Actor = agent): Mark => ({ type: "deletion", attrs: { suggestion, author: { ...author } } });
const comment = (thread: string): Mark => ({ type: "comment", attrs: { thread } });
const bold: Mark = { type: "bold" };

const t = (text: string, ...marks: Mark[]): Inline => (marks.length ? { text, marks } : { text });
const p = (id: string, ...content: Inline[]): Block => ({ id, type: "paragraph", content });

function stateOf(blocks: Block[], selection?: Selection): EditorState {
  return createState({ doc: { blocks }, ...(selection ? { selection } : {}) });
}

function texts(doc: Doc): string[] {
  return doc.blocks.map((block) => contentText(block.content ?? []));
}

function run(state: EditorState, name: string, args?: Record<string, unknown>, actor: Actor = user) {
  const result = runCommand(state, name, args, actor, { time: 0 });
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function errorOf(state: EditorState, name: string, args?: Record<string, unknown>) {
  const result = runCommand(state, name, args, user);
  if (result.ok) throw new Error(`${name} succeeded`);
  return result.error;
}

const range = (blockId: string, anchor: number, head: number, headBlock = blockId): Selection => ({ kind: "text", anchor: { blockId, offset: anchor }, head: { blockId: headBlock, offset: head } });
const caretAt = (blockId: string, offset: number): Selection => range(blockId, offset, offset);

describe("review marks in the default schema", () => {
  const valid = (mark: Mark, type = "paragraph") => validateDoc({ blocks: [{ id: "b1", type, content: [t("x", mark)] }] }, defaultSchema).ok;

  it("accept well-formed comment and suggestion marks, in code blocks too", () => {
    expect(valid(comment("t1"))).toBe(true);
    expect(valid(ins("s1"))).toBe(true);
    expect(valid(del("s1", user))).toBe(true);
    expect(valid(comment("t1"), "code_block")).toBe(true);
    expect(valid(ins("s1"), "code_block")).toBe(true);
    expect(valid(bold, "code_block")).toBe(false);
  });

  it("refuse bad ids and authors", () => {
    expect(valid({ type: "comment", attrs: {} })).toBe(false);
    expect(valid(comment(""))).toBe(false);
    expect(valid(comment("a b"))).toBe(false);
    expect(valid(comment("x".repeat(65)))).toBe(false);
    expect(valid({ type: "insertion", attrs: { suggestion: "s1" } })).toBe(false);
    expect(valid({ type: "insertion", attrs: { suggestion: "s1", author: { kind: "robot", id: "a" } } })).toBe(false);
    expect(valid({ type: "insertion", attrs: { suggestion: "s1", author: { kind: "user", id: "" } } })).toBe(false);
    expect(valid({ type: "insertion", attrs: { suggestion: "s1", author: { kind: "user", id: "u", role: "owner" } } })).toBe(false);
    expect(valid({ type: "deletion", attrs: { suggestion: "s1", author: { kind: "agent", id: "a", model: "m".repeat(257) } } })).toBe(false);
    expect(valid({ type: "deletion", attrs: { suggestion: "s1", author: "u1" } })).toBe(false);
  });

  it("let several threads and suggestions cover the same text", () => {
    expect(validateDoc({ blocks: [p("b1", t("x", comment("t1"), comment("t2"), ins("s1"), del("s2")))] }, defaultSchema).ok).toBe(true);
  });
});

describe("findSuggestions and findCommentThreads", () => {
  const doc: Doc = {
    blocks: [
      p("b1", t("Say "), t("hi", del("s2", user)), t("hello", ins("s2", user)), t(" now", comment("t1"))),
      // Bold splits the runs of s1; they still read as one range.
      p("b2", t("old ", del("s1")), t("words", del("s1"), bold), t(" new", ins("s1"), comment("t1"))),
    ],
  };

  it("list suggestions in document order, with joined ranges and their author", () => {
    expect(findSuggestions(doc)).toEqual([
      { id: "s2", author: user, insertions: [{ blockId: "b1", from: 6, to: 11 }], deletions: [{ blockId: "b1", from: 4, to: 6 }] },
      { id: "s1", author: agent, insertions: [{ blockId: "b2", from: 9, to: 13 }], deletions: [{ blockId: "b2", from: 0, to: 9 }] },
    ]);
  });

  it("list comment threads with a range per block", () => {
    expect(findCommentThreads(doc)).toEqual([{ thread: "t1", ranges: [{ blockId: "b1", from: 11, to: 15 }, { blockId: "b2", from: 9, to: 13 }] }]);
  });

  it("give a null author when the mark has none (a schema that doesn't check review marks)", () => {
    expect(findSuggestions({ blocks: [p("b1", t("x", { type: "insertion", attrs: { suggestion: "s1" } }))] })).toEqual([
      { id: "s1", author: null, insertions: [{ blockId: "b1", from: 0, to: 1 }], deletions: [] },
    ]);
  });

  it("find nothing in a doc without review marks", () => {
    expect(findSuggestions({ blocks: [p("b1", t("plain", bold))] })).toEqual([]);
    expect(findCommentThreads({ blocks: [p("b1", t("plain", bold))] })).toEqual([]);
  });
});

describe("accepting and rejecting suggestions", () => {
  const replacement = () => stateOf([p("b1", t("Say "), t("hi", del("s1")), t("hello", ins("s1")), t(" now"))]);

  it("accept keeps the inserted text and removes the deleted text", () => {
    const { state } = run(replacement(), "acceptSuggestion", { suggestion: "s1" });
    expect(state.doc.blocks).toEqual([p("b1", t("Say hello now"))]);
  });

  it("reject removes the inserted text and keeps the deleted text", () => {
    const { state } = run(replacement(), "rejectSuggestion", { suggestion: "s1" });
    expect(state.doc.blocks).toEqual([p("b1", t("Say hi now"))]);
  });

  it("is one transaction by whoever accepts, and one undo step", () => {
    const start = replacement();
    const { state, transaction } = run(start, "acceptSuggestion", { suggestion: "s1" });
    expect(transaction.actor).toEqual(user);
    expect(transaction.addToHistory).toBeUndefined();
    const undone = undo(state, user);
    if (!undone.ok) throw new Error(undone.error.message);
    expect(undone.value.state.doc).toEqual(start.doc);
  });

  it("leaves other suggestions, comments and formatting alone", () => {
    const start = stateOf([p("b1", t("a", ins("s1")), t("b", ins("s2"), bold), t("c", del("s1"), comment("t1")), t("d", del("s2")))]);
    const { state } = run(start, "acceptSuggestion", { suggestion: "s1" });
    expect(state.doc).toEqual(normalizeDoc({ blocks: [p("b1", t("a"), t("b", ins("s2"), bold), t("d", del("s2")))] }));
  });

  it("accepts or rejects many in one transaction and one undo step", () => {
    const start = stateOf([p("b1", t("x", ins("s1")), t("y", del("s2")), t("z", ins("s3")))]);
    const { state } = run(start, "rejectSuggestions", { suggestions: ["s1", "s2", "s1"] });
    expect(state.doc.blocks).toEqual([p("b1", t("y"), t("z", ins("s3")))]);
    const undone = undo(state, user);
    if (!undone.ok) throw new Error(undone.error.message);
    expect(undone.value.state.doc).toEqual(start.doc);
  });

  it("removes overlapping deleted text of two suggestions once", () => {
    const start = stateOf([p("b1", t("ab", del("s1")), t("cd", del("s1"), del("s2")), t("ef", del("s2")), t("!"))]);
    const { state } = run(start, "acceptSuggestions", { suggestions: ["s1", "s2"] });
    expect(texts(state.doc)).toEqual(["!"]);
  });

  it("works across blocks and on inline atoms", () => {
    const start = stateOf([
      p("b1", t("one", del("s1")), { type: "mention", attrs: { id: "u2" }, marks: [del("s1")] }),
      p("b2", t("two", ins("s1"))),
    ]);
    const { state } = run(start, "acceptSuggestion", { suggestion: "s1" });
    expect(state.doc.blocks).toEqual([p("b1"), p("b2", t("two"))]);
  });

  it("keeps the caret on the same text", () => {
    const { state } = run(stateOf([p("b1", t("hi ", del("s1")), t("there"))], caretAt("b1", 5)), "acceptSuggestion", { suggestion: "s1" });
    expect(state.selection).toEqual(caretAt("b1", 2));
  });

  it("refuse unknown ids and bad arguments with a code and a fix", () => {
    const error = errorOf(replacement(), "acceptSuggestion", { suggestion: "nope" });
    expect(error).toMatchObject({ code: "suggestion_not_found", details: { suggestion: "nope" } });
    expect(error.fix).toBeTruthy();
    expect(errorOf(replacement(), "acceptSuggestions", { suggestions: ["s1", "nope"] }).code).toBe("suggestion_not_found");
    expect(errorOf(replacement(), "acceptSuggestion", {}).code).toBe("invalid_arguments");
    expect(errorOf(replacement(), "acceptSuggestion", { suggestion: "__proto__ " }).code).toBe("invalid_arguments");
    expect(errorOf(replacement(), "rejectSuggestions", { suggestions: [] }).code).toBe("invalid_arguments");
    expect(errorOf(replacement(), "rejectSuggestions", { suggestions: "s1" }).code).toBe("invalid_arguments");
  });
});

describe("comment anchors", () => {
  it("addComment marks the selected text in every block it covers", () => {
    const start = stateOf([p("b1", t("first")), p("b2", t("second"))], range("b1", 2, 3, "b2"));
    const { state } = run(start, "addComment", { thread: "t1" });
    expect(state.doc.blocks).toEqual([p("b1", t("fi"), t("rst", comment("t1"))), p("b2", t("sec", comment("t1")), t("ond"))]);
    expect(findCommentThreads(state.doc)).toEqual([{ thread: "t1", ranges: [{ blockId: "b1", from: 2, to: 5 }, { blockId: "b2", from: 0, to: 3 }] }]);
  });

  it("addComment keeps other threads on the same text", () => {
    const start = stateOf([p("b1", t("text", comment("t1")))], range("b1", 0, 4));
    const { state } = run(start, "addComment", { thread: "t2" });
    expect(state.doc.blocks).toEqual([p("b1", t("text", comment("t1"), comment("t2")))]);
  });

  it("addComment needs selected text and a valid id", () => {
    expect(errorOf(stateOf([p("b1", t("text"))], caretAt("b1", 1)), "addComment", { thread: "t1" }).code).toBe("command_not_applicable");
    expect(errorOf(stateOf([p("b1", t("text"))], range("b1", 0, 2)), "addComment", { thread: 7 }).code).toBe("invalid_arguments");
  });

  it("removeComment removes the thread everywhere and nothing else", () => {
    const start = stateOf([p("b1", t("a", comment("t1"), comment("t2")), t("b", comment("t1"), bold)), p("b2", t("c", comment("t1")))]);
    const { state } = run(start, "removeComment", { thread: "t1" });
    expect(state.doc.blocks).toEqual([p("b1", t("a", comment("t2")), t("b", bold)), p("b2", t("c"))]);
    expect(errorOf(state, "removeComment", { thread: "t1" })).toMatchObject({ code: "thread_not_found", details: { thread: "t1" } });
  });

  it("are outside undo: undo after adding a comment reverts the text edit before it", () => {
    let state = stateOf([p("b1", t("ab"))], caretAt("b1", 2));
    state = run(state, "insertText", { text: "c" }).state;
    state = run(state, "selectAll").state;
    const added = run(state, "addComment", { thread: "t1" });
    expect(added.transaction.addToHistory).toBe(false);
    const undone = undo(added.state, user);
    if (!undone.ok) throw new Error(undone.error.message);
    expect(undone.value.state.doc.blocks).toEqual([p("b1", t("ab", comment("t1")))]);
  });

  it("refuse ops to apply before them, since those would land outside undo too", () => {
    const start = stateOf([p("b1", t("text"))], range("b1", 0, 4));
    const result = runCommand(start, "addComment", { thread: "t1" }, user, { before: { ops: [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [t("x")] }] } });
    expect(result.ok ? "ok" : result.error.code).toBe("invalid_arguments");
  });

  it("come back with their text when a deletion is undone", () => {
    const start = stateOf([p("b1", t("keep "), t("this", comment("t1")))], range("b1", 3, 9));
    const deleted = run(start, "deleteSelection").state;
    expect(findCommentThreads(deleted.doc)).toEqual([]);
    const undone = undo(deleted, user);
    if (!undone.ok) throw new Error(undone.error.message);
    expect(undone.value.state.doc).toEqual(start.doc);
  });
});

describe("typing next to review marks", () => {
  const typed = (content: Inline[], offset: number) => run(stateOf([p("b1", ...content)], caretAt("b1", offset)), "insertText", { text: "X" }).state.doc.blocks[0];

  it("never extends a suggestion", () => {
    expect(typed([t("ab", del("s1"))], 1)).toEqual(p("b1", t("a", del("s1")), t("X"), t("b", del("s1"))));
    expect(typed([t("ab", ins("s1"))], 1)).toEqual(p("b1", t("a", ins("s1")), t("X"), t("b", ins("s1"))));
    expect(typed([t("ab", ins("s1"))], 2)).toEqual(p("b1", t("ab", ins("s1")), t("X")));
  });

  it("extends a comment from inside, not from its edges", () => {
    expect(typed([t("ab", comment("t1"))], 1)).toEqual(p("b1", t("aXb", comment("t1"))));
    expect(typed([t("ab", comment("t1"))], 2)).toEqual(p("b1", t("ab", comment("t1")), t("X")));
  });

  it("keeps other marks from the neighbours", () => {
    expect(typed([t("ab", bold, del("s1"))], 1)).toEqual(p("b1", t("a", bold, del("s1")), t("X", bold), t("b", bold, del("s1"))));
  });
});

describe("text typed inside another actor's suggestion (#495)", () => {
  const typedInside = (mark: Mark) => run(stateOf([p("b1", t("ab", mark))], caretAt("b1", 1)), "insertText", { text: "X" }).state;

  it("survives rejecting the agent's insertion around it", () => {
    const typed = typedInside(ins("s1"));
    expect(findSuggestions(typed.doc).map((s) => s.insertions)).toEqual([[{ blockId: "b1", from: 0, to: 1 }, { blockId: "b1", from: 2, to: 3 }]]);
    expect(texts(run(typed, "rejectSuggestion", { suggestion: "s1" }).state.doc)).toEqual(["X"]);
    expect(texts(run(typed, "acceptSuggestion", { suggestion: "s1" }).state.doc)).toEqual(["aXb"]);
  });

  it("survives accepting the agent's deletion around it", () => {
    const typed = typedInside(del("s1"));
    expect(texts(run(typed, "acceptSuggestion", { suggestion: "s1" }).state.doc)).toEqual(["X"]);
    expect(texts(run(typed, "rejectSuggestion", { suggestion: "s1" }).state.doc)).toEqual(["aXb"]);
  });

  it("replacing a selection inside the agent's insertion leaves the new text out of it", () => {
    const typed = run(stateOf([p("b1", t("abcd", ins("s1")))], range("b1", 1, 3)), "insertText", { text: "XY" }).state;
    expect(typed.doc.blocks[0]).toEqual(p("b1", t("a", ins("s1")), t("XY"), t("d", ins("s1"))));
    expect(texts(run(typed, "rejectSuggestion", { suggestion: "s1" }).state.doc)).toEqual(["XY"]);
  });

  it("keeps formatting toggled on the caret, and only that", () => {
    const toggled = run(stateOf([p("b1", t("ab", bold, ins("s1")))], caretAt("b1", 1)), "toggleMark", { type: "italic" }).state;
    expect(toggled.storedMarks).toEqual([bold, { type: "italic" }]);
    const typed = run(toggled, "insertText", { text: "X" }).state;
    expect(typed.doc.blocks[0]).toEqual(p("b1", t("a", bold, ins("s1")), t("X", bold, { type: "italic" }), t("b", bold, ins("s1"))));
  });

  it("is what the caret's active marks report, which other inserts (a trigger menu's) use", () => {
    const editor = createEditor({ doc: { blocks: [p("b1", t("ab", bold, comment("t1"), ins("s1"), del("s2")))] }, selection: caretAt("b1", 1), actor: user });
    expect(editor.activeMarks()).toEqual([bold, comment("t1")]);
  });

  it("does not extend the typist's own suggestion either when suggestion mode is off: the text is a direct edit", () => {
    const typed = run(stateOf([p("b1", t("ab", ins("s1", user)))], caretAt("b1", 1)), "insertText", { text: "X" }).state;
    expect(typed.doc.blocks[0]).toEqual(p("b1", t("a", ins("s1", user)), t("X"), t("b", ins("s1", user))));
  });
});

describe("through the editor", () => {
  it("runs the review commands by name", () => {
    const editor = createEditor({ doc: { blocks: [p("b1", t("hi", del("s1")), t("hello", ins("s1")))] }, actor: user });
    expect(editor.can("acceptSuggestion", { suggestion: "s1" })).toBe(true);
    expect(editor.run("acceptSuggestion", { suggestion: "s1" }).ok).toBe(true);
    expect(texts(editor.doc)).toEqual(["hello"]);
    expect(editor.can("acceptSuggestion", { suggestion: "s1" })).toBe(false);
  });
});

describe("bounded work on many review marks", () => {
  function timed<T>(work: () => T): { value: T; ms: number } {
    work(); // warm-up
    const { ms, value } = timeFastest(work);
    return { value, ms };
  }

  /** One paragraph with `count` replacements, each split into its own runs. */
  function crowded(count: number): { state: EditorState; ids: string[] } {
    const content: Inline[] = [];
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(`s${i}`);
      content.push(t("ab", ins(`s${i}`)), t("cd", del(`s${i}`), comment("t1")), t(" "));
    }
    return { state: stateOf([p("b1", ...content)]), ids };
  }

  it("finds 20,000 suggestions in one paragraph within the time budget", () => {
    const { state } = crowded(20_000);
    const { value, ms } = timed(() => findSuggestions(state.doc));
    expect(value).toHaveLength(20_000);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses to accept 20,000 suggestions in one paragraph with too_complex, quickly", () => {
    const { state, ids } = crowded(20_000);
    const { value, ms } = timed(() => runCommand(state, "acceptSuggestions", { suggestions: ids }, user));
    expect(value.ok ? "ok" : value.error.code).toBe("too_complex");
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(errorOf(state, "removeComment", { thread: "t1" }).code).toBe("too_complex");
  });

  /** One suggestion made of `count` separate spans. Neighbours differ in author, so each run is its own span without plain text between them. */
  function fragmented(count: number): EditorState {
    const content: Inline[] = [];
    for (let i = 0; i < count; i++) content.push(t("a", ins("s1", i % 2 ? user : agent)));
    return stateOf([{ ...p("b1"), content }]); // no spread: 150,000 arguments would overflow the test itself
  }

  // Not timed. One block holding this many spans is refused by the work check before any span array is built, so this tests the refusal; the accepted case below guards the stack.
  it("refuses one suggestion made of 150,000 separate spans in one paragraph with too_complex", () => {
    const state = fragmented(150_000);
    for (const name of ["acceptSuggestion", "rejectSuggestion"] as const) {
      const result = runCommand(state, name, { suggestion: "s1" }, user);
      expect(result.ok ? "ok" : result.error.code).toBe("too_complex");
    }
  });

  it("refuses one suggestion made of 50,000 separate spans with too_complex within the time budget", () => {
    const state = fragmented(50_000);
    for (const name of ["acceptSuggestion", "rejectSuggestion"] as const) {
      const { value, ms } = timed(() => runCommand(state, name, { suggestion: "s1" }, user));
      expect(value.ok ? "ok" : value.error.code).toBe("too_complex");
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });

  /** One suggestion over `count` one-character paragraphs, grouped in quotes of 300 so each edit stays cheap. */
  function scattered(count: number): EditorState {
    const quotes: Block[] = [];
    for (let start = 0; start < count; start += 300) {
      const children: Block[] = [];
      for (let i = start; i < Math.min(count, start + 300); i++) children.push(p(`b${i}`, t("a", ins("s1"))));
      quotes.push({ id: `q${start}`, type: "blockquote", children });
    }
    return stateOf(quotes);
  }

  // Not timed: it guards against a stack overflow, and a time limit on a slow runner would only make it flaky.
  // One-character paragraphs keep the work estimate (ops x block length) under the limit, so the command runs and collects 150,000 spans of one id.
  for (const name of ["acceptSuggestion", "rejectSuggestion"] as const) {
    it(`${name} takes one suggestion spread over 150,000 short paragraphs, never a stack overflow`, () => {
      const result = runCommand(scattered(150_000), name, { suggestion: "s1" }, user);
      expect(result.ok).toBe(true);
      if (result.ok) expect(findSuggestions(result.value.state.doc)).toHaveLength(0);
    });
  }

  it("accepts 250 suggestions in one paragraph within the time budget", () => {
    const { state, ids } = crowded(250);
    const { value, ms } = timed(() => runCommand(state, "acceptSuggestions", { suggestions: ids }, user));
    expect(value.ok).toBe(true);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  // 2,500 replaced words are 5,000 edits, the most one command makes in a block.
  for (const [name, left] of [["acceptSuggestions", "ab "], ["rejectSuggestions", "cd "]] as const) {
    it(`${name} takes 2,500 replaced words in one paragraph within the time budget (#792)`, () => {
      const { state, ids } = crowded(2500);
      const { value, ms } = timed(() => runCommand(state, name, { suggestions: ids }, user));
      if (!value.ok) throw new Error(value.error.message);
      expect(texts(value.value.state.doc)).toEqual([left.repeat(2500)]);
      expect(findSuggestions(value.value.state.doc)).toEqual([]);
      expect(ms).toBeLessThan(timeBudgetMs());
      const undone = undo(value.value.state, user);
      if (!undone.ok) throw new Error(undone.error.message);
      expect(undone.value.state.doc).toEqual(state.doc);
    });
  }

  it("accepts 5,000 separate spans that become one run within the time budget (#792)", () => {
    const { value, ms } = timed(() => runCommand(fragmented(5000), "acceptSuggestion", { suggestion: "s1" }, user));
    if (!value.ok) throw new Error(value.error.message);
    expect(value.value.state.doc.blocks[0]!.content).toEqual([t("a".repeat(5000))]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses one edit more than a command makes in a block, and accepts them in two goes (#792)", () => {
    const { state, ids } = crowded(2501);
    expect(errorOf(state, "acceptSuggestions", { suggestions: ids }).code).toBe("too_complex");
    const half = run(state, "acceptSuggestions", { suggestions: ids.slice(0, 1300) }).state;
    expect(texts(run(half, "acceptSuggestions", { suggestions: ids.slice(1300) }).state.doc)).toEqual(["ab ".repeat(2501)]);
  });

  it("accepts 100 replaced words in each of 100 paragraphs at once (#792)", () => {
    const blocks: Block[] = [];
    for (let i = 0; i < 100; i++) blocks.push(p(`b${i}`, ...Array.from({ length: 100 }, () => [t("ab", ins("s1")), t("cd", del("s1")), t(" ")]).flat()));
    const { state } = run(stateOf(blocks), "acceptSuggestion", { suggestion: "s1" });
    expect(new Set(texts(state.doc))).toEqual(new Set(["ab ".repeat(100)]));
  });

  it("refuses 4,000 edits in a paragraph of 100,000 runs quickly", () => {
    const content = fragmented(4000).doc.blocks[0]!.content!.slice();
    for (let i = 0; i < 100_000; i++) content.push(i % 2 ? t("x", bold) : t("x"));
    const state = stateOf([{ ...p("b1"), content }]);
    const { value, ms } = timed(() => runCommand(state, "acceptSuggestion", { suggestion: "s1" }, user));
    expect(value.ok ? "ok" : value.error.code).toBe("too_complex");
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses more than 200,000 edits in the whole document", () => {
    const blocks: Block[] = [];
    for (let i = 0; i < 41; i++) blocks.push({ ...fragmented(5000).doc.blocks[0]!, id: `b${i}` });
    expect(errorOf(stateOf(blocks), "acceptSuggestion", { suggestion: "s1" }).code).toBe("too_complex");
  });
});
