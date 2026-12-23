import { contentText, findBlock, type Editor } from "@molat/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ben, dinnerPlan, you } from "../src/dinner-plan.ts";
import { TwoCopies } from "../src/two-copies.ts";
import { TypingBen } from "../src/typing-ben.ts";

const textOf = (editor: Editor, id: string): string => contentText(findBlock(editor.doc, id)?.content ?? []);
const write = (editor: Editor, blockId: string, offset: number, text: string): void => {
  expect(editor.apply({ ops: [{ type: "insert_inline", blockId, offset, inlines: [{ text }] }], actor: editor.actor }).ok).toBe(true);
};
const caretAt = (blockId: string, offset: number) => ({ kind: "text" as const, anchor: { blockId, offset }, head: { blockId, offset } });

describe("TwoCopies", () => {
  let copies: TwoCopies;
  beforeEach(() => void (copies = new TwoCopies(dinnerPlan, you, ben)));
  afterEach(() => copies.destroy());

  it("passes each side's edits on, with their own author and their own undo", () => {
    const authors: string[] = [];
    copies.first.editor.subscribe(({ actor }) => authors.push(actor.id));
    write(copies.first.editor, "table", 0, "A: ");
    write(copies.second.editor, "table", 3, "B: ");
    expect(authors).toEqual(["you", "ben"]);
    expect(copies.first.editor.command("undo").ok).toBe(true);
    expect(textOf(copies.second.editor, "table")).toMatch(/^B: Table/);
    expect(copies.first.editor.can("undo")).toBe(false);
  });

  it("holds both sides' edits back while the line is cut, and keeps both after", () => {
    copies.goOffline();
    write(copies.first.editor, "table", 0, "A: ");
    write(copies.second.editor, "table", 5, " (big)");
    write(copies.second.editor, "cake", 0, "! ");
    expect([copies.waitingIn(copies.first), copies.waitingIn(copies.second)]).toEqual([1, 2]);
    expect(textOf(copies.second.editor, "table")).not.toContain("A: ");
    copies.goOnline();
    expect([copies.waitingIn(copies.first), copies.waitingIn(copies.second)]).toEqual([0, 0]);
    expect(copies.first.editor.doc).toEqual(copies.second.editor.doc);
    expect(textOf(copies.first.editor, "table")).toMatch(/^A: Table \(big\) for eight/);
  });

  it("shows a shared caret in the other copy, moves it with the text, and hides it while the line is cut", () => {
    copies.second.share(caretAt("cake", 5));
    expect(copies.first.peerCaret).toEqual({ blockId: "cake", offset: 5 });
    write(copies.first.editor, "cake", 0, "So: ");
    expect(copies.first.peerCaret).toEqual({ blockId: "cake", offset: 9 });
    copies.goOffline();
    expect(copies.first.peerCaret).toBeNull();
    copies.goOnline();
    expect(copies.first.peerCaret).toEqual({ blockId: "cake", offset: 9 });
    copies.second.share(null);
    expect(copies.first.peerCaret).toBeNull();
  });

  it("lets Ben type his line in his own copy, and somewhere else when that block is gone", () => {
    const typing = new TypingBen(copies.second.editor);
    typing.start();
    expect(typing.type(3)).toEqual(caretAt("cake", 37));
    while (typing.isTyping) typing.type(1);
    expect(textOf(copies.first.editor, "cake")).toBe("Still open: who picks up the cake? I can, on the way over.");
    copies.first.editor.apply({ ops: [{ type: "remove_block", blockId: "cake" }], actor: you });
    typing.start();
    typing.type(Infinity);
    expect(textOf(copies.first.editor, "table")).toContain("Half past six");
    typing.start();
    typing.type(Infinity);
    expect(typing.hasMore).toBe(false);
  });
});
