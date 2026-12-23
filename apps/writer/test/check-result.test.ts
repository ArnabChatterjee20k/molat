import { blockHash, contentText, createEditor, findSuggestions, textBlocks } from "@molat/engine";
import type { Actor, Block, BlockId, Doc, Editor } from "@molat/engine";
import { toMarkdown } from "@molat/format";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { applyCheckEdits, checkLimits, parseCheckResult, type CheckEdit } from "../src/check-result.ts";

const you: Actor = { kind: "user", id: "you" };
const agent: Actor = { kind: "agent", id: "molat-writer", model: "test-model", runId: "run-1" };

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });

function setup(blocks: Block[]): Editor {
  return createEditor({ doc: { blocks }, actor: you });
}

const shownOf = (doc: Doc): Map<BlockId, string> => new Map([...textBlocks(doc)].map((block) => [block.id, blockHash(block)]));
const edit = (blockId: string, find: string, replace: string, extra: Partial<CheckEdit> = {}): CheckEdit => ({ blockId, find, replace, reason: "because", kind: "clearer", alternatives: ["other"], ...extra });
const answer = (...edits: unknown[]) => JSON.stringify({ edits });
const good = { blockId: "p1", find: "a", replace: "b", reason: "r", kind: "grammar", alternatives: ["c"] };

describe("reading a check answer", () => {
  test("a list, an object with edits, and a fenced answer all read", () => {
    for (const text of [JSON.stringify([good]), answer(good), "```json\n" + answer(good) + "\n```", "  " + answer(good) + "  "]) {
      const parsed = parseCheckResult(text);
      expect(parsed.ok && parsed.value.edits).toEqual([{ blockId: "p1", find: "a", replace: "b", reason: "r", kind: "grammar", alternatives: ["c"] }]);
    }
  });

  test("entries of the wrong shape are dropped and counted, never repaired", () => {
    const bad: unknown[] = [
      null, 7, "text", [], {},
      { ...good, blockId: 5 }, { ...good, blockId: "has space" }, { ...good, blockId: "x".repeat(65) },
      { ...good, find: "" }, { ...good, find: 3 }, { ...good, find: "a\nb" }, { ...good, find: "x".repeat(checkLimits.maxFindChars + 1) },
      { ...good, replace: 3 }, { ...good, replace: "￼" }, { ...good, find: "same", replace: "same" },
      { ...good, kind: "invented" }, { ...good, kind: 3 }, { ...good, kind: undefined },
      { ...good, reason: 4 }, { ...good, alternatives: "not a list" },
      { ...good, find: "lone \uD800 surrogate" }, { ...good, replace: "lone \uDC00" },
    ];
    const parsed = parseCheckResult(answer(good, ...bad));
    expect(parsed.ok && parsed.value.edits).toHaveLength(1);
    expect(parsed.ok && parsed.value.dropped).toBe(bad.length);
  });

  test("a missing reason or alternatives is fine; bad or repeated alternatives are filtered, and at most three are kept", () => {
    const { reason, alternatives, ...bare } = good;
    const parsed = parseCheckResult(answer(bare, { ...good, alternatives: ["x", "x", 4, "", "b", "y", "z", "w"] }));
    expect(parsed.ok && parsed.value.edits.map((e) => [e.reason, e.alternatives])).toEqual([["", []], ["r", ["x", "y", "z"]]]);
  });

  test("whole answers of the wrong shape fail with the package's own error", () => {
    const code = (text: string) => { const parsed = parseCheckResult(text); return parsed.ok ? "ok" : parsed.error.code; };
    expect(code("")).toBe("empty_answer");
    expect(code("```")).toBe("empty_answer");
    expect(code("Sure! Here are some edits")).toBe("invalid_json");
    expect(code('{"edits": [')).toBe("invalid_json");
    expect(code("42")).toBe("invalid_shape");
    expect(code('{"edits": 4}')).toBe("invalid_shape");
    expect(code('{"other": []}')).toBe("invalid_shape");
    expect(code("x".repeat(checkLimits.maxChars + 1))).toBe("too_large");
  });

  test("an own __proto__ key in an entry reads as a plain field and pollutes nothing", () => {
    const parsed = parseCheckResult(`{"edits":[{"__proto__":{"kind":"grammar"},"constructor":"x","blockId":"p1","find":"a","replace":"b","kind":"grammar"}]}`);
    expect(parsed.ok && parsed.value.edits).toHaveLength(1);
    expect(({} as Record<string, unknown>).kind).toBeUndefined();
    const inherited = parseCheckResult(`[{"blockId":"p1","find":"a","replace":"b"}]`);
    expect(inherited.ok && inherited.value.dropped).toBe(1);
  });

  test("more edits than the cap: the rest are dropped", () => {
    const parsed = parseCheckResult(answer(...Array.from({ length: checkLimits.maxEdits + 25 }, () => good)));
    expect(parsed.ok && parsed.value.edits).toHaveLength(checkLimits.maxEdits);
    expect(parsed.ok && parsed.value.dropped).toBe(25);
  });

  test("hostile answers of 190 KB finish within the time budget with the package's own error or a bounded result", () => {
    const size = 190_000;
    const cases: Record<string, string> = {
      "unclosed openers": "[".repeat(size),
      "deep objects": '{"edits":'.repeat(size / 9),
      "unterminated string": '{"edits":["' + "\\".repeat(size),
      "quotes": '"'.repeat(size),
      "many entries": '{"edits":[' + '{"blockId":"p1","find":"a","replace":"b","kind":"grammar"},'.repeat(Math.floor(size / 60)) + "{}]}",
      "long strings": answer({ ...good, find: "a".repeat(size) }),
      "closers": "]".repeat(size) + "}".repeat(size / 2 - 1),
    };
    for (const [name, text] of Object.entries(cases)) {
      parseCheckResult(text); // warm-up
      const { ms, value: parsed } = timeFastest(() => parseCheckResult(text));
      expect(ms, name).toBeLessThan(timeBudgetMs());
      if (!parsed.ok) expect(["invalid_json", "invalid_shape", "too_deep", "too_large", "empty_answer"], name).toContain(parsed.error.code);
    }
  });
});

describe("applying check edits as suggestions", () => {
  const save = () => {
    const saved = new Map<string, { reason: string; alternatives: readonly string[] }>();
    return { saved, saveDetails: async (id: string, details: { reason: string; alternatives: readonly string[] }) => void saved.set(id, details) };
  };
  const finalText = (editor: Editor) => toMarkdown(editor.doc, { suggestions: "accepted" }).trim();

  test("the found words are struck through and the new words follow, by the agent, with the reason and alternatives saved", async () => {
    const editor = setup([paragraph("p1", "In order to win, we utilize tools.")]);
    const { saved, saveDetails } = save();
    const outcome = await applyCheckEdits(editor, [edit("p1", "In order to", "To", { kind: "shorter", reason: "Shorter.", alternatives: ["So we can"] })], { actor: agent, shown: shownOf(editor.doc), saveDetails });
    expect(outcome.applied).toHaveLength(1);
    expect(outcome.skipped).toEqual([]);
    const [suggestion] = findSuggestions(editor.doc);
    expect(suggestion!.author).toEqual(agent);
    expect(suggestion!.deletions).toEqual([{ blockId: "p1", from: 0, to: 11 }]);
    expect(suggestion!.insertions).toEqual([{ blockId: "p1", from: 11, to: 13 }]);
    expect(contentText(editor.doc.blocks[0]!.content!)).toBe("In order toTo win, we utilize tools.");
    expect(saved.get(suggestion!.id)).toEqual({ kind: "shorter", reason: "Shorter.", alternatives: ["So we can"] });
    expect(finalText(editor)).toBe("To win, we utilize tools.");
  });

  test("the user's undo does not take the agent's suggestion back, and accepting is one undo step of the user's", async () => {
    const editor = setup([paragraph("p1", "We utilize tools.")]);
    await applyCheckEdits(editor, [edit("p1", "utilize", "use")], { actor: agent, shown: shownOf(editor.doc), saveDetails: async () => {} });
    const withSuggestion = editor.doc;
    editor.run("undo");
    expect(editor.doc).toBe(withSuggestion);
    const [suggestion] = findSuggestions(editor.doc);
    expect(editor.run("acceptSuggestion", { suggestion: suggestion!.id }).ok).toBe(true);
    expect(finalText(editor)).toBe("We use tools.");
    expect(findSuggestions(editor.doc)).toEqual([]);
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc).toEqual(withSuggestion);
  });

  test("words found twice, or not at all, are skipped and the document stays as it was", async () => {
    const editor = setup([paragraph("p1", "We utilize it and utilize that."), paragraph("p2", "Nothing here.")]);
    const before = editor.doc;
    const outcome = await applyCheckEdits(editor, [edit("p1", "utilize", "use"), edit("p2", "missing words", "x"), edit("p2", "Nothing", "Something", { find: "nothing" })], { actor: agent, shown: shownOf(editor.doc), saveDetails: async () => {} });
    expect(outcome.applied).toEqual([]);
    expect(outcome.skipped.map((s) => s.why)).toEqual(["find_not_unique", "find_not_found", "find_not_found"]);
    expect(editor.doc).toBe(before);
  });

  test("an unknown block, a block that was not shown, and a block that is not text are skipped", async () => {
    const editor = setup([paragraph("p1", "One two."), paragraph("p2", "Three four."), { id: "r", type: "horizontal_rule" }]);
    const shown = shownOf(editor.doc);
    shown.delete("p2");
    shown.set("r", "any hash");
    const outcome = await applyCheckEdits(editor, [edit("gone", "x", "y"), edit("p2", "Three", "3"), edit("r", "x", "y")], { actor: agent, shown, saveDetails: async () => {} });
    expect(outcome.skipped.map((s) => s.why)).toEqual(["block_not_found", "not_checked", "not_a_text_block"]);
  });

  test("a block the user changed after the check started is stale: skipped, never applied to the wrong words", async () => {
    const editor = setup([paragraph("p1", "We utilize tools."), paragraph("p2", "Also utilize this.")]);
    const shown = shownOf(editor.doc);
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "Hey. " }] }], actor: you });
    const outcome = await applyCheckEdits(editor, [edit("p1", "utilize", "use"), edit("p2", "utilize", "use")], { actor: agent, shown, saveDetails: async () => {} });
    expect(outcome.skipped.map((s) => [s.edit.blockId, s.why])).toEqual([["p1", "block_changed"]]);
    expect(outcome.applied.map((a) => a.edit.blockId)).toEqual(["p2"]);
    expect(contentText(editor.doc.blocks[0]!.content!)).toBe("Hey. We utilize tools.");
  });

  test("an edit to words the check may not change is left out", async () => {
    const editor = setup([paragraph("p1", "We utilize a lot of tools.")]);
    const outcome = await applyCheckEdits(editor, [edit("p1", "utilize", "use"), edit("p1", "a lot of", "many")], { actor: agent, shown: shownOf(editor.doc), mayChange: (blockId, from, to) => blockId === "p1" && from === 3 && to === 10, saveDetails: async () => {} });
    expect(outcome.applied.map((a) => a.edit.find)).toEqual(["utilize"]);
    expect(outcome.skipped.map((s) => s.why)).toEqual(["not_asked"]);
  });

  test("several edits in one block all apply, and a later edit never lands on words an earlier suggestion holds", async () => {
    const editor = setup([paragraph("p1", "In order to win, we utilize a lot of tools.")]);
    const outcome = await applyCheckEdits(
      editor,
      [edit("p1", "In order to", "To"), edit("p1", "utilize", "use"), edit("p1", "order", "x"), edit("p1", "a lot of tools", "many tools")],
      { actor: agent, shown: shownOf(editor.doc), saveDetails: async () => {} },
    );
    expect(outcome.applied).toHaveLength(3);
    expect(outcome.skipped.map((s) => s.why)).toEqual(["overlaps_suggestion"]);
    expect(finalText(editor)).toBe("To win, we use many tools.");
  });

  test("the new words keep the first replaced word's marks", async () => {
    const editor = setup([{ id: "p1", type: "paragraph", content: [{ text: "Make it " }, { text: "really", marks: [{ type: "bold" }] }, { text: " simple." }] }]);
    await applyCheckEdits(editor, [edit("p1", "really", "very")], { actor: agent, shown: shownOf(editor.doc), saveDetails: async () => {} });
    const inserted = editor.doc.blocks[0]!.content!.find((inline) => "text" in inline && inline.text === "very")!;
    expect(inserted.marks?.map((mark) => mark.type).sort()).toEqual(["bold", "insertion"]);
  });

  test("an empty replacement is a suggested deletion", async () => {
    const editor = setup([paragraph("p1", "It is really fast.")]);
    await applyCheckEdits(editor, [edit("p1", "really ", "")], { actor: agent, shown: shownOf(editor.doc), saveDetails: async () => {} });
    const [suggestion] = findSuggestions(editor.doc);
    expect(suggestion!.insertions).toEqual([]);
    expect(finalText(editor)).toBe("It is fast.");
  });

  test("when the details cannot be saved the suggestion stays and the outcome says how many cards are bare", async () => {
    const editor = setup([paragraph("p1", "We utilize tools.")]);
    const outcome = await applyCheckEdits(editor, [edit("p1", "utilize", "use")], { actor: agent, shown: shownOf(editor.doc), saveDetails: async () => { throw new Error("offline"); } });
    expect(outcome.applied).toHaveLength(1);
    expect(outcome.detailsMissing).toBe(1);
    expect(findSuggestions(editor.doc)).toHaveLength(1);
  });
});
