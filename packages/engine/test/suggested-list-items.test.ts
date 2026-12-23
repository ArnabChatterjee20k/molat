// Suggested changes to single list items (#543): each is accepted, rejected and undone on its own, and
// rejecting always gives back the list as it was.
import { describe, expect, it } from "vitest";
import { createEditor, findBlock, findBlockSuggestions, findPlace, findSuggestions, validateDoc, withSuggestionsResolved } from "../src/index.ts";
import type { Actor, Block, Doc, Editor, Operation } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

const ann: Actor = { kind: "user", id: "ann" };
const bo: Actor = { kind: "user", id: "bo" };
const reviewer: Actor = { kind: "user", id: "reviewer" };

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const item = (id: string, ...children: Block[]): Block => ({ id, type: "list_item", children });
const bullets = (id: string, ...children: Block[]): Block => ({ id, type: "bullet_list", children });
const numbers = (id: string, start: number, ...children: Block[]): Block => ({ id, type: "ordered_list", attrs: { start }, children });

/** Words that share letters, so text put in the wrong place reads differently. */
const shopping = (): Doc => ({
  blocks: [
    bullets("l", item("i1", p("apple", "apple")), item("i2", p("banana", "banana"), bullets("n", item("n1", p("cabbage", "cabbage")), item("n2", p("bean", "bean")), item("n3", p("pea", "pea")))), item("i3", p("papaya", "papaya")), item("i4", p("empty", ""))),
    p("end", "the end"),
  ],
});

type Step = readonly [command: string, args?: Record<string, unknown>] | readonly [caret: { readonly at: string; readonly offset?: number; readonly to?: string }];

function expectOk(result: { ok: boolean; error?: { code: string; message: string } }): void {
  if (!result.ok) throw new Error(`${result.error?.code}: ${result.error?.message}`);
}

function editorOn(doc: Doc, isSuggesting: boolean, actor = ann): Editor {
  let now = 0;
  // Far apart, so each command is an undo step of its own.
  const editor = createEditor({ doc, actor, now: () => (now += 60_000) });
  if (isSuggesting) expectOk(editor.run("setSuggesting", { on: true }));
  return editor;
}

function take(editor: Editor, steps: readonly Step[]): void {
  for (const [step, args] of steps) {
    if (typeof step === "string") expectOk(editor.run(step, args));
    else {
      const point = (blockId: string) => ({ blockId, offset: step.offset ?? 0 });
      expectOk(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point(step.at), head: point(step.to ?? step.at) } }));
    }
    expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
  }
}

const idsOf = (doc: Doc) => [...new Set([...findBlockSuggestions(doc).map((found) => found.suggestion), ...findSuggestions(doc).map((found) => found.id)])];

function resolve(doc: Doc, accept: boolean, suggestions = idsOf(doc)): Doc {
  const editor = createEditor({ doc, actor: reviewer });
  expectOk(editor.run(accept ? "acceptSuggestions" : "rejectSuggestions", { suggestions }));
  expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
  return editor.doc;
}

const withoutIds = (doc: Doc): unknown => JSON.parse(JSON.stringify(doc.blocks, (key, value: unknown) => (key === "id" ? undefined : value)));

const caret = (at: string, offset = 0): readonly [{ at: string; offset: number }] => [{ at, offset }];

describe("a suggested change to a list item", () => {
  const cases: [string, Doc, Step[]][] = [
    ["Enter in the middle of an item", shopping(), [caret("papaya", 3), ["splitBlock"]]],
    ["Enter in an item with a sub-list", shopping(), [caret("banana", 6), ["splitBlock"], ["insertText", { text: "bread" }]]],
    ["Enter in the empty last item", shopping(), [caret("empty"), ["splitBlock"]]],
    ["Tab", shopping(), [caret("papaya", 2), ["indent"]]],
    ["Tab on an item with a sub-list", shopping(), [caret("banana"), ["indent"]]],
    ["Tab over several items", shopping(), [[{ at: "banana", to: "empty" }], ["indent"]]],
    ["Shift+Tab on the first nested item", shopping(), [caret("cabbage"), ["outdent"]]],
    ["Shift+Tab on a middle nested item", shopping(), [caret("bean"), ["outdent"]]],
    ["Shift+Tab on the last nested item", shopping(), [caret("pea"), ["outdent"]]],
    ["Shift+Tab over every nested item", shopping(), [[{ at: "cabbage", to: "pea" }], ["outdent"]]],
    ["the first item made a paragraph", shopping(), [caret("apple"), ["toggleList", { type: "bullet_list" }]]],
    ["a middle item made a paragraph", shopping(), [caret("papaya"), ["toggleList", { type: "bullet_list" }]]],
    ["a middle item with a sub-list made a paragraph", shopping(), [caret("banana"), ["deleteBackward"]]],
    ["an item of a numbered list made a paragraph", { blocks: [numbers("o", 4, item("o1", p("one", "one")), item("o2", p("none", "none")), item("o3", p("nine", "nine"))), p("end", "end")] }, [caret("none"), ["outdent"]]],
    ["Delete at the end of the item before one with a sub-list", shopping(), [caret("apple", 5), ["deleteForward"]]],
    ["Enter, a word, Tab, a word, Enter, a word, Shift+Tab", shopping(), [caret("papaya", 6), ["splitBlock"], ["insertText", { text: "pear" }], ["indent"], ["splitBlock"], ["insertText", { text: "peach" }], ["outdent"]]],
    ["Tab, then Tab on the next item", shopping(), [caret("papaya"), ["indent"], caret("empty"), ["indent"]]],
    ["Tab twice", shopping(), [caret("papaya"), ["indent"], ["indent"]]],
    ["Shift+Tab twice", shopping(), [caret("bean"), ["outdent"], ["outdent"]]],
    ["Tab after the item before is suggested for removal", shopping(), [caret("papaya"), ["indent"], caret("pea", 0), ["outdent"]]],
  ];
  for (const [name, doc, steps] of cases) {
    it(`${name}: accepting gives the direct edit, rejecting the original, undo the document before`, () => {
      const suggesting = editorOn(doc, true);
      const direct = editorOn(doc, false);
      take(suggesting, steps);
      take(direct, steps);
      expect(idsOf(suggesting.doc).length).toBeGreaterThan(0);
      expect(withoutIds(resolve(suggesting.doc, true))).toEqual(withoutIds(direct.doc));
      expect(resolve(suggesting.doc, false)).toEqual(doc);
      while (suggesting.run("undo").ok);
      expect(suggesting.doc).toEqual(doc);
    });
  }

  it("moved up or down is one suggestion, and moved back is none", () => {
    const move = (blockId: string, index: number): Operation => ({ type: "move_block", blockId, parentId: "l", index });
    const editor = editorOn(shopping(), true);
    expectOk(editor.apply({ ops: [move("i3", 0)], actor: ann }));
    expect(idsOf(editor.doc)).toHaveLength(1);
    expect(resolve(editor.doc, true).blocks[0]!.children!.map((child) => child.id)).toEqual(["i3", "i1", "i2", "i4"]);
    expect(resolve(editor.doc, false)).toEqual(shopping());
    expectOk(editor.apply({ ops: [move("i3", findPlace(editor.doc, "i4")!.index - 1)], actor: ann }));
    expect(editor.doc).toEqual(shopping());
  });

  it("Tab and then Shift+Tab leaves no suggestion", () => {
    const editor = editorOn(shopping(), true);
    take(editor, [caret("papaya"), ["indent"], ["outdent"]]);
    expect(editor.doc).toEqual(shopping());
  });

  it("each of several is accepted and rejected on its own", () => {
    const editor = editorOn(shopping(), true);
    take(editor, [caret("papaya"), ["indent"], caret("empty"), ["outdent"], caret("apple", 2), ["splitBlock"]]);
    const ids = idsOf(editor.doc);
    expect(ids).toHaveLength(3);
    for (const id of ids) {
      const others = ids.filter((other) => other !== id);
      expect(resolve(resolve(editor.doc, false, [id]), false, others)).toEqual(shopping());
      expect(withoutIds(resolve(resolve(editor.doc, true, [id]), true, others))).toEqual(withoutIds(resolve(editor.doc, true)));
      const alone = editorOn(resolve(editor.doc, false, others), false);
      expect(idsOf(alone.doc)).toEqual([id]);
    }
  });

  it("skips an item suggested for removal: Tab puts the item under the one before that", () => {
    const editor = editorOn(shopping(), true);
    expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: "i2" }], actor: ann }));
    take(editor, [caret("papaya"), ["indent"]]);
    expect(findPlace(resolve(editor.doc, true), "i3")!.parentId).toBe(findPlace(editor.doc, "i3")!.parentId);
    expect(findPlace(editor.doc, findPlace(editor.doc, "i3")!.parentId!)!.parentId).toBe("i1");
    expect(resolve(editor.doc, false)).toEqual(shopping());
  });

  it("Tab and Shift+Tab over thousands of items finish within the time budget", () => {
    const items = Array.from({ length: 1_500 }, (_, i) => item(`i${i}`, p(`p${i}`, `word ${i}`)));
    const flat: Doc = { blocks: [bullets("l", ...items)] };
    const nested: Doc = { blocks: [bullets("o", item("oi", p("op", "top"), bullets("l", ...items)))] };
    for (const [command, doc] of [["indent", flat], ["outdent", nested]] as const) {
      const { ms, value } = timeFastest(() => {
        const editor = editorOn(doc, true);
        take(editor, [[{ at: "p1", to: "p1498" }], [command]]);
        return editor.doc;
      });
      expect(ms, command).toBeLessThan(timeBudgetMs());
      expect(findBlockSuggestions(value).length).toBeGreaterThan(2_900);
    }
  });

  it("is refused with a reason around a line that is suggested to join another item", () => {
    const editor = editorOn(shopping(), true);
    take(editor, [caret("apple", 5), ["deleteForward"]]);
    const before = editor.doc;
    for (const [at, command] of [["papaya", "indent"], ["bean", "outdent"]] as const) {
      take(editor, [caret(at)]);
      expect(editor.run(command), command).toMatchObject({ ok: false, error: { code: "suggestion_unsupported", message: expect.stringContaining("suggested to join a block in another container") } });
      expect(editor.doc).toEqual(before);
    }
  });
});

describe("a list whose type is suggested to change", () => {
  const tasks = (doc: Doc): Doc => JSON.parse(JSON.stringify(doc).replaceAll("bullet_list", "task_list").replaceAll("list_item", "task_item")) as Doc;
  const move = (index: number): Operation => ({ type: "move_block", blockId: "n2", parentId: "n", index });
  const changes: [string, (editor: Editor) => { ok: boolean }][] = [
    ["Tab", (editor) => editor.run("indent")],
    ["Shift+Tab", (editor) => editor.run("outdent")],
    ["removing it", (editor) => editor.apply({ ops: [{ type: "remove_block", blockId: "n2" }], actor: editor.actor })],
    ["moving up", (editor) => editor.apply({ ops: [move(0)], actor: editor.actor })],
    ["moving down", (editor) => editor.apply({ ops: [move(2)], actor: editor.actor })],
  ];
  for (const [from, doc, to] of [["bullets to to-dos", shopping(), "task_list"], ["to-dos to bullets", tasks(shopping()), "bullet_list"]] as const) {
    for (const [name, change] of changes) {
      it(`${from}: ${name} is refused with a reason, by the same person or another, and rejecting gives the list back`, () => {
        for (const actor of [ann, bo]) {
          const changed = editorOn(doc, true);
          take(changed, [caret("bean"), ["toggleList", { type: to }]]);
          const editor = editorOn(changed.doc, true, actor);
          // Someone else's pending change on the item itself is what stands in the way of removing it.
          if (actor === bo && name === "removing it") continue;
          take(editor, [caret("bean")]);
          const result = change(editor);
          expect(result).toMatchObject({ ok: false, error: { code: "suggestion_unsupported", message: expect.stringContaining("a list whose type is suggested to change") } });
          expect(editor.doc).toEqual(changed.doc);
          expect(resolve(editor.doc, false)).toEqual(doc);
        }
      });

      it(`${from}, after ${name}: refused where an item left its place, and rejecting gives the list back`, () => {
        const editor = editorOn(doc, true);
        take(editor, [caret("bean")]);
        expectOk(change(editor) as { ok: boolean; error?: { code: string; message: string } });
        const before = editor.doc;
        take(editor, [caret("cabbage")]);
        expect(editor.run("toggleList", { type: to })).toMatchObject({ ok: false, error: { code: "suggestion_unsupported", message: expect.stringContaining("suggested to be removed or moved") } });
        expect(editor.doc).toEqual(before);
        expect(resolve(editor.doc, false)).toEqual(doc);
      });
    }
  }

  it("rejecting only the type change keeps items added since, suggested or direct, as items of the list", () => {
    for (const isSuggesting of [true, false]) {
      for (const [doc, to, type] of [[shopping(), "task_list", "list_item"], [tasks(shopping()), "bullet_list", "task_item"]] as const) {
        const changed = editorOn(doc, true);
        take(changed, [caret("bean"), ["toggleList", { type: to }]]);
        const [change] = idsOf(changed.doc);
        const editor = editorOn(changed.doc, isSuggesting, bo);
        take(editor, [caret("bean", 4), ["splitBlock"], ["insertText", { text: "bread" }]]);
        const rejected = resolve(editor.doc, false, [change!]);
        const items = findBlock(rejected, "n")!.children!;
        expect(items.map((child) => child.type)).toEqual([type, type, type, type]);
        if (isSuggesting) expect(resolve(rejected, false)).toEqual(doc);
        else expect(idsOf(rejected)).toEqual([]);
      }
    }
  });

  const toDo = (id: string, ...children: Block[]): Block => ({ id, type: "task_item", children });

  it("a move out of a list of another type can be rejected once what was around its former place is gone: the item stays, as its list's", () => {
    const doc: Doc = { blocks: [{ id: "t", type: "task_list", children: [toDo("t1", p("a", "a"), bullets("m", item("m1", p("b", "b"), bullets("k", item("k1", p("c", "c"))))))] }, p("z", "z")] };
    const editor = editorOn(doc, true);
    take(editor, [caret("b"), ["deleteBackward"], caret("c"), ["deleteBackward"]]);
    expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: "m1" }], actor: editor.actor }));
    const accepted = resolve(editor.doc, true, [findBlock(editor.doc, "m1")!.suggestion!.suggestion]);
    const rejected = resolve(accepted, false);
    expect(idsOf(rejected)).toEqual([]);
    expect(rejected.blocks[0]!.children).toEqual([toDo("t1", p("a", "a")), toDo("k1", p("c", "c"))]);
  });

  it("a move out of a sub-list of another type can be rejected after someone made its former place an item of the outer list", () => {
    for (const key of ["splitBlock", "outdent"]) {
      const doc: Doc = { blocks: [bullets("l", item("i1", p("cherry", "cherry"), { id: "s", type: "task_list", children: [toDo("s1", p("lemon", "lemon")), toDo("s2", p("mango", "mango"))] }), item("i2", p("grape", "grape")))] };
      const editor = editorOn(doc, true);
      take(editor, [caret("lemon"), ["outdent"]]);
      const [move] = idsOf(editor.doc);
      const place = findBlockSuggestions(editor.doc).find((found) => found.moved === "s1")!.blockId;
      const direct = editorOn(editor.doc, false, bo);
      take(direct, [caret(findBlock(editor.doc, place)!.children![0]!.id), [key]]);
      const rejected = resolve(direct.doc, false, [move!]);
      expect(idsOf(rejected)).toEqual([]);
      const found = JSON.stringify(rejected);
      for (const word of ["cherry", "lemon", "mango", "grape"]) expect(found.split(`"text":"${word}"`)).toHaveLength(2);
      expect(findBlock(rejected, "s1")!.type).toBe("list_item");
    }
  });

  it("bullets to numbers doesn't get in the way", () => {
    const editor = editorOn(shopping(), true);
    take(editor, [caret("bean"), ["toggleList", { type: "ordered_list" }], ["indent"]]);
    expect(resolve(editor.doc, false)).toEqual(shopping());
    for (const id of idsOf(editor.doc)) expect(resolve(resolve(editor.doc, false, [id]), false)).toEqual(shopping());
  });
});

it("undo takes back an item's suggested removal, Shift+Tab and Enter below, one by one", () => {
  const doc: Doc = { blocks: [bullets("l", ...["cab", "apple", "banana", "papaya"].map((word) => item(`${word}-item`, p(word, word)))), p("end", "end")] };
  const editor = editorOn(doc, true);
  const before: Doc[] = [doc];
  expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: "cab-item" }], actor: ann }));
  before.push(editor.doc);
  take(editor, [caret("banana"), ["outdent"]]);
  before.push(editor.doc);
  take(editor, [caret("end"), ["splitBlock"]]);
  for (const was of before.reverse()) {
    expectOk(editor.run("undo"));
    expect(editor.doc).toEqual(was);
  }
});

describe("two joins around one sub-list", () => {
  // Accepting them would nest the last sub-item differently depending on the order.
  const outline = (): Doc => ({ blocks: [bullets("l", item("i1", p("apple", "apple"), bullets("n", item("n1", p("banana", "banana"), bullets("m", item("m1", p("bean", "bean")))), item("n2", p("pea", "pea"), bullets("k", item("k1", p("pear", "pear"))))))), p("end", "the end")] });

  it("the second is refused with a reason, in either order", () => {
    for (const [first, second] of [[["apple", 5], ["bean", 4]], [["bean", 4], ["apple", 5]]] as const) {
      const editor = editorOn(outline(), true);
      take(editor, [caret(first[0], first[1]), ["deleteForward"]]);
      const before = editor.doc;
      take(editor, [caret(second[0], second[1])]);
      expect(editor.run("deleteForward")).toMatchObject({ ok: false, error: { code: "suggestion_unsupported", message: expect.stringContaining("suggested to join") } });
      expect(editor.doc).toEqual(before);
    }
  });
});

describe("direct edits by someone else next to a suggested Tab", () => {
  const list = (...lines: string[]): Doc => ({ blocks: [bullets("l", ...lines.map((line) => item(`${line}-item`, p(line, line)))), p("end", "the end")] });
  const lines = (doc: Doc) => {
    const found: string[] = [];
    const visit = (blocks: readonly Block[], depth: number) => {
      for (const block of blocks) {
        if (block.content) found.push(`${"  ".repeat(depth)}${block.content.map((inline) => ("text" in inline ? inline.text : "")).join("")}`);
        visit(block.children ?? [], block.type === "list_item" ? depth + 1 : depth);
      }
    };
    visit(doc.blocks, 0);
    return found;
  };
  const tabbed = () => {
    const editor = editorOn(list("apple", "banana", "papaya"), true);
    take(editor, [caret("banana"), ["indent"]]);
    return editor.doc;
  };

  it("Tab on the item after it goes under the item before, not under the former place", () => {
    const direct = editorOn(tabbed(), false, bo);
    take(direct, [caret("papaya"), ["indent"]]);
    expect(lines(resolve(direct.doc, true))).toEqual(["  apple", "    banana", "    papaya", "the end"]);
    expect(lines(resolve(direct.doc, false))).toEqual(["  apple", "  banana", "  papaya", "the end"]);
  });

  it("items made in it with Enter stay items after it, accepted or rejected", () => {
    const direct = editorOn(tabbed(), false, bo);
    take(direct, [caret("banana", 6), ["splitBlock"], ["insertText", { text: "bread" }], ["splitBlock"], ["insertText", { text: "pear" }]]);
    expect(lines(resolve(direct.doc, true))).toEqual(["  apple", "    banana", "    bread", "    pear", "  papaya", "the end"]);
    const rejected = resolve(direct.doc, false);
    expect(lines(rejected)).toEqual(["  apple", "  banana", "  bread", "  pear", "  papaya", "the end"]);
    expect(rejected.blocks[0]!.children).toHaveLength(5);
  });
});

describe("accepting a join that empties an item with someone else's change (#722)", () => {
  function joinedOutOfMoved(): { doc: Doc; join: string; move: string } {
    const moving = editorOn(shopping(), true, bo);
    expectOk(moving.apply({ ops: [{ type: "move_block", blockId: "i3", parentId: "l", index: 1 }], actor: bo }));
    const move = idsOf(moving.doc)[0]!;
    const joining = editorOn(moving.doc, true);
    take(joining, [caret("apple", 5), ["deleteForward"]]);
    return { doc: joining.doc, move, join: idsOf(joining.doc).find((id) => id !== move)! };
  }

  it("an export settles the join even when the item carries a kind of suggestion this version can't read", () => {
    const joining = editorOn(shopping(), true);
    take(joining, [caret("apple", 5), ["deleteForward"]]);
    const newer = JSON.parse(JSON.stringify(joining.doc)) as Doc;
    const source = newer.blocks[0]!.children![1]! as { suggestion?: unknown; children?: Block[] };
    source.suggestion = { kind: "newer", suggestion: "s9", author: bo, previous: null };
    source.children = [source.children![0]!];
    expect(findBlock(withSuggestionsResolved(newer, "accepted"), "apple")!.content).toEqual([{ text: "applebanana" }]);
    expect(findBlock(withSuggestionsResolved(newer, "original"), "banana")!.content).toEqual([{ text: "banana" }]);
  });

  it("waits for that change, and works once it is resolved or with it", () => {
    const { doc, move, join } = joinedOutOfMoved();
    const editor = createEditor({ doc, actor: reviewer });
    expect(editor.run("acceptSuggestion", { suggestion: join })).toMatchObject({ ok: false, error: { code: "command_not_applicable", details: { blockId: "i3", suggestion: move } } });
    expect(editor.doc).toEqual(doc);
    for (const accepted of [resolve(resolve(doc, true, [move]), true, [join]), resolve(doc, true)]) {
      expect(findBlock(accepted, "apple")!.content).toEqual([{ text: "applepapaya" }]);
      expect(findBlock(accepted, "i3")).toBeUndefined();
      expect(idsOf(accepted)).toEqual([]);
    }
    expect(resolve(doc, false)).toEqual(shopping());
  });
});
