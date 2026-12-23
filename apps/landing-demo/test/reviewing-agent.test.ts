import { contentText, findBlock, findSuggestions, withSuggestionsResolved, type Editor } from "@molat/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentActor, openingDocument, openingSuggestion, visitorActor } from "../src/opening-document.ts";
import { ReviewingAgent } from "../src/reviewing-agent.ts";
import { TwoCopies } from "../src/two-copies.ts";

const textOf = (editor: Editor, id: string): string => contentText(findBlock(editor.doc, id)?.content ?? []);

describe("ReviewingAgent", () => {
  let copies: TwoCopies;
  let agent: ReviewingAgent;
  let visitor: Editor;
  beforeEach(() => {
    copies = new TwoCopies(openingDocument, visitorActor, agentActor);
    visitor = copies.first.editor;
    agent = new ReviewingAgent(copies.second.editor);
  });
  afterEach(() => copies.destroy());
  const finish = (): void => {
    for (let ticks = 0; agent.status !== "done"; ticks++) {
      if (ticks > 1000) throw new Error("The agent never finished.");
      agent.tick();
    }
  };
  const write = (blockId: string, offset: number, text: string) => visitor.apply({ ops: [{ type: "insert_inline", blockId, offset, inlines: [{ text }] }], actor: visitorActor });

  it("types one suggestion with a reason, and the visitor decides on it", () => {
    finish();
    const found = findSuggestions(visitor.doc);
    expect(found).toHaveLength(2);
    expect(found.every(({ id, author }) => author?.kind === "agent" && agent.reasonFor(id))).toBe(true);
    expect(visitor.can("undo")).toBe(false);
    expect(visitor.command("rejectSuggestion", { suggestion: found[1]!.id }).ok).toBe(true);
    expect(visitor.command("acceptSuggestion", { suggestion: openingSuggestion }).ok).toBe(true);
    expect(textOf(visitor, "title")).toBe("People and agents edit the same document.");
    expect(textOf(copies.second.editor, "how")).toBe(contentText(openingDocument.blocks[2]!.content!));
  });

  it("leaves a sentence in the headline either way, and undo brings the suggestion back", () => {
    for (const [command, text] of [["acceptSuggestion", "People and agents edit the same document."], ["rejectSuggestion", "People edit the same document."]] as const) {
      expect(visitor.command(command, { suggestion: openingSuggestion }).ok).toBe(true);
      expect(textOf(visitor, "title")).toBe(text);
      expect(findSuggestions(visitor.doc)).toHaveLength(0);
      expect(visitor.command("undo").ok).toBe(true);
      expect(findSuggestions(visitor.doc).map(({ id }) => id)).toEqual([openingSuggestion]);
      expect(agent.reasonFor(openingSuggestion)).toBeDefined();
    }
  });

  it("writes the same at once with reduced motion", () => {
    agent.finishNow();
    expect(agent.status).toBe("done");
    expect(findSuggestions(visitor.doc)).toHaveLength(2);
  });

  it("stops when the visitor deletes the block it is typing in, and writes nowhere else", () => {
    while (agent.status !== "typing") agent.tick();
    agent.tick();
    visitor.apply({ ops: [{ type: "remove_block", blockId: "how" }], actor: visitorActor });
    finish();
    expect(visitor.doc.blocks.map(({ id }) => id)).toEqual(["title", "what"]);
    expect(textOf(visitor, "what")).toBe(contentText(openingDocument.blocks[1]!.content!));
  });

  it("checks the visitor's own text and suggests each fix on its own", () => {
    write("what", 0, "In order to test teh the the page!! ");
    expect(agent.check()).toBe(4);
    const accepted = withSuggestionsResolved(visitor.doc, "accepted");
    expect(contentText(findBlock(accepted, "what")!.content!)).toMatch(/^To test the the page! Molat is/);
    expect(textOf(visitor, "what")).toContain("In order to");
    // What is already suggested isn't suggested again.
    expect(agent.check()).toBe(0);
    for (const { id } of findSuggestions(visitor.doc)) visitor.command("rejectSuggestion", { suggestion: id });
    expect(textOf(visitor, "what")).toMatch(/^In order to test teh the the page!! Molat/);
  });

  it("finds nothing in the page's own text", () => {
    expect(agent.check()).toBe(0);
  });
});
