// @vitest-environment happy-dom
// Suggestions on whole blocks in the panel, the card and the shortcuts, and how little a keystroke reads.
import { createEditor, defineBlock, findSuggestions, type Actor, type Block, type BlockSuggestion, type Doc } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import type { MolatEditor, MolatSuggestionCard } from "../src/index.ts";
import { suggestionAtCaret, suggestionsIn } from "../src/suggestion-reading.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { cleanup, mount, settle } from "./dom.ts";
import { caret, createTestEditor } from "./editor.ts";

afterEach(cleanup);

const ada: Actor = { kind: "user", id: "ada" };
const bo: Actor = { kind: "user", id: "bo" };
const on = (kind: BlockSuggestion["kind"], suggestion: string, extra: Partial<BlockSuggestion> = {}): BlockSuggestion => ({ kind, suggestion, author: ada, ...extra });
const para = (id: string, text: string, suggestion?: BlockSuggestion): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [], ...(suggestion ? { suggestion } : {}) });

const everyKind = (): Doc => ({
  blocks: [
    para("a", "First."),
    para("b", "Second.", on("split", "s-split", { from: "a" })),
    para("c", "Third.", on("join", "s-join")),
    { ...para("d", "Title", on("set", "s-set", { previous: { blockType: "paragraph" } })), type: "heading", attrs: { level: 2 } },
    { id: "q", type: "blockquote", children: [para("q1", "Quoted.")], suggestion: on("insert", "s-new") },
    { id: "hr", type: "horizontal_rule", suggestion: on("remove", "s-rule", { author: bo }) },
    // One suggestion with a text part before its block part.
    { id: "m", type: "paragraph", content: [{ text: "Mixed" }, { text: " more", marks: [{ type: "deletion", attrs: { suggestion: "s-mixed", author: { ...ada } } }] }] },
    para("n", "Gone.", on("remove", "s-mixed")),
    para("z", "Plain."),
  ],
});

describe("the panel", () => {
  test("lists suggestions that only change blocks, in words, with text and block parts of one id together", async () => {
    const controller = createTestEditor({ doc: everyKind(), selection: caret("a", 0) });
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    expect(root.querySelector(".molat-suggestions-title")!.textContent).toBe("Suggestions (6)");
    expect([...root.querySelectorAll(".molat-suggestions-author-name")].map((name) => name.textContent)).toEqual(["ada (5)", "bo (1)"]);
    const rows = [...root.querySelectorAll("[data-suggestion]")].map((row) => [row.closest("[data-block]")!.getAttribute("data-block"), row.getAttribute("data-suggestion"), [...row.querySelectorAll(".molat-suggestions-show > :not(.molat-suggestions-by)")].map((part) => part.textContent)]);
    expect(rows).toEqual([
      ["b", "s-split", ["New paragraph break"]],
      ["c", "s-join", ["Remove paragraph break"]],
      ["d", "s-set", ["Change Text to Heading 2"]],
      ["q", "s-new", ["New block: Quote Quoted."]],
      ["hr", "s-rule", ["Remove block: Divider"]],
      ["m", "s-mixed", [" more", "Remove block: Text Gone."]],
    ]);
    expect(root.querySelector('[data-block="hr"] .molat-suggestions-block-heading')!.firstChild!.textContent).toBe("Divider");
  });

  test("Accept all makes every change and Reject all none of them", async () => {
    for (const [action, ids] of [["accept-all", ["a", "b", "d", "q", "m", "z"]], ["reject-all", ["a", "c", "d", "hr", "m", "n", "z"]]] as const) {
      const controller = createTestEditor({ doc: everyKind(), selection: caret("a", 0) });
      const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
      root.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!.click();
      await settle();
      expect(controller.doc.blocks.map((block) => block.id), action).toEqual(ids);
      expect(suggestionsIn(controller.doc)).toEqual([]);
      expect(root.querySelector(".molat-suggestions-empty")).not.toBeNull();
      await cleanup();
    }
  });

  test("Show puts the caret at a text block's start, and selects a block without text", async () => {
    const controller = createTestEditor({ doc: everyKind(), selection: caret("a", 3) });
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    const show = (id: string) => root.querySelector<HTMLButtonElement>(`[data-suggestion="${id}"] [data-action="show"]`)!.click();
    show("s-join");
    expect(controller.selection).toEqual(caret("c", 0));
    show("s-rule");
    expect(controller.selection).toEqual({ kind: "blocks", blockIds: ["hr"] });
  });

  test("a suggestion on many blocks shows the first few and counts the rest", async () => {
    const blocks = [...Array.from({ length: 40 }, (_, i) => para(`g${i}`, `Line ${i}`, on("remove", "s-many"))), para("z", "Plain.")];
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, createTestEditor({ doc: { blocks }, selection: caret("z", 0) }));
    const lines = [...root.querySelectorAll('[data-suggestion="s-many"] .molat-suggestion-block-change')].map((line) => line.textContent);
    expect(lines).toEqual(["Remove block: Text Line 0", "Remove block: Text Line 1", "Remove block: Text Line 2", "and 37 more blocks"]);
  });

  test("follows text typed inside a block suggested for removal", async () => {
    const doc: Doc = { blocks: [{ id: "q", type: "blockquote", children: [para("q1", "Old")], suggestion: on("remove", "s1") }, para("z", "Plain.")] };
    const controller = createTestEditor({ doc, selection: caret("z", 0) });
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    controller.apply({ ops: [{ type: "insert_inline", blockId: "q1", offset: 3, inlines: [{ text: " words" }] }], actor: bo });
    await settle();
    expect(root.querySelector('[data-suggestion="s1"] del')!.textContent).toBe("Old words");
  });

  /** A document whose blocks `ids` were suggested for removal in the editor. */
  function markedForRemoval(blocks: Block[], ids: string[]): Doc {
    const controller = createTestEditor({ doc: { blocks }, selection: caret("z", 0) });
    controller.run("setSuggesting", { on: true });
    expect(controller.apply({ ops: ids.map((blockId) => ({ type: "remove_block", blockId })), actor: controller.actor }).ok).toBe(true);
    return controller.doc;
  }

  test("the panel and the card say when a block changed after it was suggested for removal, and stop saying it once it is back (#722)", async () => {
    const quoted: Block = { id: "q", type: "blockquote", children: [para("q1", "Old")] };
    const controller = createTestEditor({ doc: markedForRemoval([quoted, para("e", ""), para("z", "Plain.")], ["q", "e"]), selection: caret("z", 0) });
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    const element = document.createElement("molat-editor") as MolatEditor;
    const card = document.createElement("molat-suggestion-card") as MolatSuggestionCard;
    document.body.append(element, card);
    element.controller = card.controller = controller;
    const lines = (within: string) => [...document.querySelectorAll(`${within} .molat-suggestion-block-change`)].map((line) => line.textContent);
    expect(lines("molat-suggestions-panel")).toEqual(["Remove block: Quote Old", "Remove block: Text"]);
    controller.apply({ ops: [{ type: "insert_inline", blockId: "q1", offset: 3, inlines: [{ text: " words" }] }, { type: "insert_inline", blockId: "e", offset: 0, inlines: [{ text: "Mine" }] }], actor: controller.actor });
    await settle();
    const expected = ["Remove block: Quote Old words Changed since it was marked", "Remove empty line Has content now, so accepting keeps it"];
    expect(lines("molat-suggestions-panel")).toEqual(expected);
    controller.select(caret("q1", 1));
    await settle();
    expect(lines(".molat-suggestion-card-content")).toEqual(expected);
    controller.run("undo");
    await settle();
    expect(lines("molat-suggestions-panel")).toEqual(["Remove block: Quote Old", "Remove block: Text"]);
  });

  test("an empty line written in since is not said to stay when a block around it is suggested for removal too", async () => {
    const quoted: Block = { id: "q", type: "blockquote", children: [para("e", ""), para("q1", "Old")] };
    const controller = createTestEditor({ doc: markedForRemoval([quoted, para("z", "Plain.")], ["e", "q"]), selection: caret("z", 0) });
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    controller.apply({ ops: [{ type: "insert_inline", blockId: "e", offset: 0, inlines: [{ text: "Mine" }] }], actor: bo });
    await settle();
    const lines = [...root.querySelectorAll(".molat-suggestion-block-change")].map((line) => line.textContent);
    expect(lines).toContain("Remove empty line Changed since it was marked");
    expect(lines.join()).not.toContain("keeps it");
  });

  test("an empty line that accepting keeps is not counted as changed", async () => {
    const controller = createTestEditor({ doc: markedForRemoval([para("a", "a"), para("b", "b"), para("c", "c"), para("e", ""), para("z", "Plain.")], ["a", "b", "c", "e"]), selection: caret("z", 0) });
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    controller.apply({ ops: [{ type: "insert_inline", blockId: "e", offset: 0, inlines: [{ text: "Mine" }] }], actor: bo });
    await settle();
    expect([...root.querySelectorAll(".molat-suggestion-block-change")].at(-1)!.textContent).toBe("and 1 more block");
  });

  test("a custom block read without its default attrs hasn't changed (#857)", async () => {
    const poll = defineBlock({ type: "poll", spec: { kind: "atom", attrs: { votes: { default: 1, validate: (value) => typeof value === "number" } } } });
    const open = (blocks: readonly Block[]) => createEditor({ blocks: [poll], doc: { blocks: [...blocks, para("z", "Plain.")] }, selection: caret("z", 0) });
    const ids = ["g0", "g1", "g2", "g3"];
    const marking = open(ids.map((id) => ({ id, type: "poll", attrs: { votes: 1 } })));
    marking.run("setSuggesting", { on: true });
    expect(marking.apply({ ops: ids.map((blockId) => ({ type: "remove_block", blockId })), actor: marking.actor }).ok).toBe(true);
    const controller = open(marking.doc.blocks.slice(0, 4).map(({ attrs: _, ...block }) => block));
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    const said = () => [...root.querySelectorAll(".molat-suggestion-note, .molat-suggestion-block-change:last-child")].map((part) => part.textContent);
    expect(said()).toEqual(["and 1 more block"]);
    controller.apply({ ops: ["g0", "g3"].map((blockId) => ({ type: "set_block", blockId, attrs: { votes: 2 } })), actor: bo });
    await settle();
    expect(said()).toEqual(["Changed since it was marked", "and 1 more block, 1 changed since marked"]);
  });

  test("changes in the blocks it only counts are counted too", async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `g${i}`);
    const controller = createTestEditor({ doc: markedForRemoval([...ids.map((id) => para(id, id)), para("z", "Plain.")], ids), selection: caret("z", 0) });
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    controller.apply({ ops: [{ type: "insert_inline", blockId: "g5", offset: 0, inlines: [{ text: "x" }] }], actor: bo });
    await settle();
    expect([...root.querySelectorAll(".molat-suggestion-block-change")].at(-1)!.textContent).toBe("and 3 more blocks, 1 changed since marked");
  });
});

describe("a suggested move (#543)", () => {
  const original = (): Doc => ({ blocks: [{ id: "q", type: "blockquote", children: [para("b", "Bee."), para("c", "Sea.")] }, para("z", "Plain.")] });
  const moved = (): Doc => ({
    blocks: [
      { id: "q", type: "blockquote", children: [para("spot", "", on("remove", "s-move", { moved: "b" })), para("c", "Sea.")] },
      para("z", "Plain."),
      para("b", "Bee.", on("move", "s-move", { from: "spot" })),
    ],
  });
  const accepted = (): Doc => ({ blocks: [{ id: "q", type: "blockquote", children: [para("c", "Sea.")] }, para("z", "Plain."), para("b", "Bee.")] });

  test("is one entry in the panel, at the block, and its buttons and Accept all and Reject all resolve both parts", async () => {
    for (const [action, expected] of [["accept", accepted()], ["reject", original()], ["accept-all", accepted()], ["reject-all", original()]] as const) {
      const controller = createTestEditor({ doc: moved(), selection: caret("z", 0) });
      const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
      const rows = [...root.querySelectorAll('[data-suggestion="s-move"]')];
      expect(rows.map((row) => row.closest("[data-block]")!.getAttribute("data-block"))).toEqual(["b"]);
      expect([...rows[0]!.querySelectorAll(".molat-suggestion-block-change")].map((line) => line.textContent)).toEqual(["Move block: Text Bee."]);
      (action.endsWith("all") ? root : rows[0]!).querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!.click();
      await settle();
      expect(controller.doc, action).toEqual(expected);
      await cleanup();
    }
  });

  test("its card opens from either part, and its buttons resolve both", async () => {
    for (const [action, expected] of [["accept", accepted()], ["reject", original()]] as const) {
      for (const at of ["spot", "b"]) {
        const controller = createTestEditor({ doc: moved(), selection: caret(at, 0) });
        expect(suggestionAtCaret(controller.doc, controller.selection)?.id, at).toBe("s-move");
        const element = document.createElement("molat-editor") as MolatEditor;
        const card = document.createElement("molat-suggestion-card") as MolatSuggestionCard;
        document.body.append(element, card);
        element.controller = card.controller = controller;
        await settle();
        expect(card.suggestion, at).toBe("s-move");
        expect(document.querySelector(".molat-suggestion-card-content .molat-suggestion-change")!.textContent).toBe("Move block: Text Bee.");
        document.querySelector<HTMLButtonElement>(`.molat-suggestion-card-content button[data-action="${action}"]`)!.click();
        await settle();
        expect(controller.doc, `${action} from ${at}`).toEqual(expected);
        await cleanup();
      }
    }
  });

  test("a former place left over from a block that is gone says so", async () => {
    const doc = moved();
    const controller = createTestEditor({ doc: { blocks: doc.blocks.slice(0, 2) }, selection: caret("z", 0) });
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    expect(root.querySelector('[data-suggestion="s-move"] .molat-suggestion-block-change')!.textContent).toBe("Moved block no longer here");
  });
});

describe("the suggestion at the caret", () => {
  test("is the block suggestion the caret's block has or is inside; a break only at its start", () => {
    const doc = everyKind();
    expect(suggestionAtCaret(doc, caret("b", 0))?.id).toBe("s-split");
    expect(suggestionAtCaret(doc, caret("b", 2))).toBeNull();
    expect(suggestionAtCaret(doc, caret("d", 3))?.id).toBe("s-set");
    expect(suggestionAtCaret(doc, caret("q1", 4))?.id).toBe("s-new");
    expect(suggestionAtCaret(doc, { kind: "blocks", blockIds: ["hr"] })?.id).toBe("s-rule");
    expect(suggestionAtCaret(doc, { kind: "blocks", blockIds: ["hr", "n"] })).toBeNull();
    expect(suggestionAtCaret(doc, caret("z", 0))).toBeNull();
  });

  test("the innermost wins, and suggested text wins over the block around it", () => {
    const doc: Doc = {
      blocks: [{ id: "q", type: "blockquote", suggestion: on("insert", "outer"), children: [para("q1", "in", on("remove", "inner")), { id: "q2", type: "paragraph", content: [{ text: "new", marks: [{ type: "insertion", attrs: { suggestion: "words", author: { ...bo } } }] }] }] }],
    };
    expect(suggestionAtCaret(doc, caret("q1", 1))?.id).toBe("inner");
    expect(suggestionAtCaret(doc, caret("q2", 1))?.id).toBe("words");
  });

  test("the card opens for it and rejects it, and the shortcut accepts it", async () => {
    const element = document.createElement("molat-editor") as MolatEditor;
    const card = document.createElement("molat-suggestion-card") as MolatSuggestionCard;
    document.body.append(element, card);
    const controller = createTestEditor({ doc: everyKind(), selection: caret("n", 2) });
    element.controller = card.controller = controller;
    await settle();
    expect(card.suggestion).toBe("s-mixed");
    expect(document.querySelector(".molat-suggestion-card-content .molat-suggestion-change")!.textContent).toContain("Remove block: Text");

    controller.select(caret("d", 1));
    await settle();
    expect(card.suggestion).toBe("s-set");
    document.querySelector<HTMLButtonElement>('.molat-suggestion-card-content button[data-action="reject"]')!.click();
    await settle();
    expect(controller.doc.blocks.find((block) => block.id === "d")!.type).toBe("paragraph");

    controller.select(caret("c", 0));
    await settle();
    element.view!.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    expect(controller.doc.blocks.map((block) => block.id)).not.toContain("c");
  });

  test("the pointer opens the card over a removed block, not over a block after a suggested break", async () => {
    const element = document.createElement("molat-editor") as MolatEditor;
    const card = document.createElement("molat-suggestion-card") as MolatSuggestionCard;
    document.body.append(element, card);
    element.controller = card.controller = createTestEditor({ doc: everyKind(), selection: caret("z", 2) });
    await settle();
    const over = async (id: string) => {
      element.view!.dom.querySelector(`[data-block-id="${id}"]`)!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
      await settle();
    };
    await over("b");
    expect(card.suggestion).toBeNull();
    await over("n");
    expect(card.suggestion).toBe("s-mixed");
  });

  test("one this version can't read opens nothing, also when it shares its id with one it can (#727)", () => {
    const newer = { kind: "glow", suggestion: "s1", author: bo } as unknown as BlockSuggestion;
    const doc: Doc = { blocks: [para("a", "one", newer), para("b", "two", on("remove", "s1"))] };
    expect(suggestionAtCaret(doc, caret("a", 1))).toBeNull();
    expect(suggestionAtCaret(doc, caret("b", 1))?.id).toBe("s1");
  });
});

describe("reading suggestions", () => {
  test("matches the engine's reading of the text parts", () => {
    const doc = everyKind();
    const texts = suggestionsIn(doc).filter((suggestion) => suggestion.insertions.length + suggestion.deletions.length > 0);
    expect(texts.map(({ blocks: _, start: __, ...suggestion }) => suggestion)).toEqual(findSuggestions(doc));
  });

  test("typing in a block without suggestions reads only that block, and gives the same list back", () => {
    let reads = 0;
    const counted = (block: Block): Block => new Proxy(block, { get: (target, key, receiver) => (key === "content" && reads++, Reflect.get(target, key, receiver)) });
    const blocks = [...everyKind().blocks, ...Array.from({ length: 500 }, (_, i) => para(`x${i}`, "text"))].map(counted);
    const before = suggestionsIn({ blocks });
    expect(before).toHaveLength(6);
    reads = 0;
    const after = suggestionsIn({ blocks: blocks.map((block) => (block.id === "x250" ? counted(para("x250", "texts")) : block)) });
    expect(after).toBe(before);
    expect(reads).toBeLessThanOrEqual(1);
  });

  test("stays within the time budget on many marked blocks, deep nesting and long text", () => {
    let nested: Block = para("deep", "x".repeat(200_000), on("remove", "deep"));
    for (let i = 0; i < 90; i++) nested = { id: `n${i}`, type: "blockquote", children: [nested], suggestion: on("insert", `n${i}`) };
    const many = (): Doc => ({ blocks: [nested, ...Array.from({ length: 20_000 }, (_, i) => para(`b${i}`, "text", on("remove", i % 2 ? "same" : `s${i}`)))].map((block) => ({ ...block })) });
    expect(suggestionsIn(many())).toHaveLength(10_092);
    expect(timeFastest(() => suggestionsIn(many())).ms).toBeLessThan(timeBudgetMs());
  });
});
