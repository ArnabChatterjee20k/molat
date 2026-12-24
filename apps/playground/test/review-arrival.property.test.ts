// The page and its comment panel look at what an edit changed instead of the whole document: they must miss nothing.
import { createEditor, findCommentThreads, findSuggestions, type Block, type Editor, type EditorChange } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "@molat/sync";
import fc from "fast-check";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { mayChangeThreads } from "../../../packages/elements/src/comment-text.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bringsSuggestion } from "../src/suggestion-arrival.ts";

const insertion = { type: "insertion", attrs: { suggestion: "s1", author: { kind: "user", id: "ben" } } };
const comment = { type: "comment", attrs: { thread: "pasted" } };
const line = (id: string, text: string, marks: { type: string; attrs?: object }[] = []): Block => ({ id, type: "paragraph", content: [{ text, ...(marks.length ? { marks } : {}) }] }) as Block;

const stepArb = fc.record({
  who: fc.constantFrom("ana", "ana", "ben"),
  kind: fc.constantFrom("type", "type", "delete", "delete line", "enter", "join", "bold", "code", "comment", "uncomment", "suggest", "accept", "reject", "move block", "move text", "copy text", "paste", "paste marked", "remove block", "quote", "code block", "replace all", "undo", "undo", "redo"),
  block: fc.nat({ max: 9 }),
  to: fc.nat({ max: 9 }),
  at: fc.nat({ max: 12 }),
  size: fc.nat({ max: 8 }),
});
type Step = typeof stepArb extends fc.Arbitrary<infer T> ? T : never;

/** Runs a step where it can be run; a refused one changes nothing. */
function take(editor: Editor, { kind, block, to, at, size }: Step, n: number): void {
  const { actor, doc } = editor;
  const target = doc.blocks[block % doc.blocks.length]!;
  const point = (id: number, offset: number) => {
    const found = doc.blocks[id % doc.blocks.length]!;
    const length = (found.content ?? []).reduce((sum, inline) => sum + ("text" in inline ? inline.text.length : 1), 0);
    return { blockId: found.id, offset: Math.min(offset, length) };
  };
  if (target.content) editor.apply({ ops: [], actor, selectionAfter: { kind: "text", anchor: point(block, at), head: point(block, at + size) } });
  switch (kind) {
    case "type": return void editor.run("insertText", { text: "ab " });
    case "delete": return void editor.run("deleteBackward");
    case "delete line":
      editor.apply({ ops: [], actor, selectionAfter: { kind: "text", anchor: point(block, 0), head: point(block, Number.MAX_SAFE_INTEGER) } });
      return void editor.run("deleteSelection");
    case "enter": return void editor.run("splitBlock");
    case "join":
      editor.apply({ ops: [], actor, selectionAfter: { kind: "text", anchor: point(block, 0), head: point(block, 0) } });
      return void editor.run("joinBackward");
    case "bold": case "code": return void editor.run("toggleMark", { type: kind });
    case "comment": return void editor.run("addComment", { thread: `t${to % 4}` });
    case "uncomment": return void editor.run("removeComment", { thread: `t${to % 4}` });
    case "suggest": return void editor.run("setSuggesting", { on: !editor.isActive("suggesting") });
    case "accept": case "reject": {
      const [first] = findSuggestions(doc);
      if (first) editor.run(`${kind}Suggestion`, { suggestion: first.id });
      return;
    }
    case "move block": return void editor.apply({ ops: [{ type: "move_block", blockId: target.id, parentId: null, index: to % doc.blocks.length }], actor });
    case "move text": case "copy text": return void editor.run("moveContent", { anchor: point(block, at), head: point(block, at + size), to: point(to, 0), isCopy: kind === "copy text" });
    case "paste": return void editor.run("insertContent", { blocks: [line("x", "one"), line("y", "two")] });
    case "paste marked": return void editor.apply({ ops: [{ type: "insert_block", parentId: null, index: to % (doc.blocks.length + 1), block: line(`m${n}`, "marked", [size % 2 ? insertion : comment]) }], actor });
    case "remove block": return void editor.apply({ ops: [{ type: "remove_block", blockId: target.id }], actor });
    case "quote": return void editor.run("toggleContainer", { type: "blockquote" });
    case "code block": return void editor.run("setBlockType", { type: "code_block" });
    case "replace all": return void editor.apply({ ops: [...doc.blocks.map(({ id }) => ({ type: "remove_block" as const, blockId: id })), { type: "insert_block", parentId: null, index: 0, block: line(`r${n}`, "new", size % 3 ? [] : [comment, insertion]) }], actor });
    default: editor.run(kind);
  }
}

const threadsOf = (editor: Editor): string => findCommentThreads(editor.doc).map(({ thread }) => thread).join(" ");

/** Follows an editor as the page and the comment panel do, and checks both against a full search after each change. */
function follow(editor: Editor, seen: Set<string>, missed: string[]): void {
  let threads = threadsOf(editor);
  let hadSuggestions = findSuggestions(editor.doc).length > 0;
  editor.subscribe(({ transaction, isRemote }: EditorChange) => {
    if (transaction.ops.some(mayChangeThreads)) threads = threadsOf(editor);
    else if (transaction.ops.length > 0) seen.add(isRemote ? "skipped remote" : "skipped");
    if (threads !== threadsOf(editor)) missed.push(`threads after ${transaction.ops.map((op) => op.type)}`);
    const hasSuggestions = findSuggestions(editor.doc).length > 0;
    if (hasSuggestions && !hadSuggestions) {
      seen.add("suggestion");
      if (!transaction.ops.some(bringsSuggestion)) missed.push(`suggestion after ${transaction.ops.map((op) => op.type)}`);
    }
    hadSuggestions = hasSuggestions;
    if (threads !== "") seen.add("thread");
  });
}

it("finds the comments and the first suggestion that a search of the whole document finds, after any edit by either person", () => {
  const seen = new Set<string>();
  fc.assert(
    fc.property(fc.array(stepArb, { minLength: 1, maxLength: 30 }), (steps) => {
      const missed: string[] = [];
      const [a, b] = [new Y.Doc(), new Y.Doc()];
      const writer = bindYDoc(a, { onRemoteTransaction: () => {} });
      writer.applyOperations([line("p1", "hello", [{ type: "comment", attrs: { thread: "t1" } }]), line("p2", "more", [{ type: "comment", attrs: { thread: "t2" } }]), line("p3", "the end")].map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })));
      writer.destroy();
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
      a.on("update", (update: Uint8Array, origin: unknown) => void (origin !== "peer" && Y.applyUpdate(b, update, "peer")));
      b.on("update", (update: Uint8Array, origin: unknown) => void (origin !== "peer" && Y.applyUpdate(a, update, "peer")));
      const open = (ydoc: Y.Doc, id: string) => {
        const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id } });
        const binding = bindEditor(ydoc, editor, { canWrite: true });
        follow(editor, seen, missed);
        return { editor, binding };
      };
      const people = { ana: open(a, "ana"), ben: open(b, "ben") };
      steps.forEach((step, n) => take(people[step.who].editor, step, n));
      people.ana.binding.destroy();
      people.ben.binding.destroy();
      expect(missed).toEqual([]);
    }),
    { numRuns: propertyRuns() },
  );
  expect([...seen].sort()).toEqual(["skipped", "skipped remote", "suggestion", "thread"]);
});
