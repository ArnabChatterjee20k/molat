import { createEditor, findSuggestions } from "@molat/engine";
import type { Actor } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { startSuggestedReplacement } from "../src/replace-stream.ts";
import { createUnfinishedSuggestions } from "../src/unfinished-suggestions.ts";

const you: Actor = { kind: "user", id: "you" };
const agent: Actor = { kind: "agent", id: "molat-writer", model: "test-model", runId: "run-1" };

/** Three paragraphs: the agent has finished new words for the first two, and is in the middle of the third. */
function setup() {
  const said: string[] = [];
  const unfinished = createUnfinishedSuggestions(
    createEditor({ doc: { blocks: ["p1", "p2", "p3"].map((id) => ({ id, type: "paragraph", content: [{ text: `Old ${id}.` }] })) }, actor: you }),
    (message) => said.push(message),
  );
  const { editor } = unfinished;
  const written = ["p1", "p2", "p3"].map((blockId) => {
    const started = startSuggestedReplacement(editor, { blockId, from: 0, to: 7 }, agent);
    if (!started.ok) throw new Error(started.error.message);
    const isWritten = unfinished.startWriting(() => [started.value.suggestion]);
    started.value.push(blockId === "p3" ? "Half a" : `New ${blockId}.`);
    if (blockId !== "p3") isWritten();
    return { ...started.value, isWritten };
  });
  const text = () => editor.doc.blocks.map(({ content }) => content!.filter((inline) => !inline.marks?.some((mark) => mark.type === "insertion")).map((inline) => ("text" in inline ? inline.text : "")).join(""));
  return { editor, said, text, written, ids: written.map((one) => one.suggestion), waiting: () => findSuggestions(editor.doc).map((one) => one.id) };
}

describe("while the agent writes a suggestion", () => {
  test("accepting all accepts the finished ones and leaves that one, which can be accepted when it is done", () => {
    const { editor, said, text, written, ids, waiting } = setup();
    expect(editor.run("acceptSuggestions", { suggestions: ids }).ok).toBe(true);
    expect(text()).toEqual(["New p1.", "New p2.", "Old p3."]);
    expect(waiting()).toEqual([ids[2]]);
    expect(said).toEqual(["Accepted the finished suggestions. The one the agent is still writing is left."]);
    written[2]!.push(" sentence, whole.");
    written[2]!.isWritten();
    expect(editor.run("acceptSuggestions", { suggestions: [ids[2]!] }).ok).toBe(true);
    expect(text()[2]).toBe("Half a sentence, whole.");
    expect(said).toHaveLength(1);
  });

  test("rejecting all rejects the finished ones and leaves that one; one undo brings them back", () => {
    const { editor, said, text, ids, waiting } = setup();
    expect(editor.run("rejectSuggestions", { suggestions: ids }).ok).toBe(true);
    expect(text()).toEqual(["Old p1.", "Old p2.", "Old p3."]);
    expect(waiting()).toEqual([ids[2]]);
    expect(said).toEqual(["Rejected the finished suggestions. The one the agent is still writing is left."]);
    editor.run("undo");
    expect(waiting()).toEqual(ids);
  });

  test("it can't be accepted by itself, from the card or the panel", () => {
    const { editor, said, ids } = setup();
    const { doc } = editor;
    for (const [command, args] of [["acceptSuggestion", { suggestion: ids[2] }], ["acceptSuggestions", { suggestions: [ids[2]] }]] as const) {
      expect(editor.can(command, args)).toBe(false);
      expect(editor.run(command, args)).toMatchObject({ ok: false, error: { code: "suggestion_unfinished" } });
    }
    expect(editor.doc).toBe(doc);
    expect(said).toEqual(Array(2).fill("The agent is still writing this suggestion. Accept it when it is done."));
  });

  test("rejecting it by itself brings the words back, and the agent can't write on", () => {
    for (const plural of [false, true]) {
      const { editor, said, written, ids, waiting } = setup();
      expect((plural ? editor.run("rejectSuggestions", { suggestions: [ids[2]!] }) : editor.run("rejectSuggestion", { suggestion: ids[2]! })).ok).toBe(true);
      expect(waiting()).toEqual(ids.slice(0, 2));
      expect(written[2]!.push(" more")).toMatchObject({ ok: false, error: { code: "suggestion_gone" } });
      expect(said).toEqual([]);
    }
  });

  test("finished ones by themselves, other commands and wrong arguments go through as they are", () => {
    const { editor, said, ids } = setup();
    expect(editor.can("acceptSuggestions", { suggestions: ids })).toBe(true);
    expect(editor.run("acceptSuggestion", { suggestion: ids[0]! }).ok).toBe(true);
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.run("acceptSuggestions").ok).toBe(false);
    expect(editor.run("acceptSuggestions", { suggestions: "all" }).ok).toBe(false);
    expect(said).toEqual([]);
  });
});
