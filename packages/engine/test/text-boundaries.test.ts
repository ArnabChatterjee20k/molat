// An emoji takes two UTF-16 units, and half of one is no text at all: it can't be stored, so it becomes
// U+FFFD. The engine never keeps a half (#162), and refuses an edit made here whose offset is inside an
// emoji, with the offsets around it (#719).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyOperation, applyTransaction, blockHash, contentText, createEditor, createState, defaultSchema, defineBlock, findBlock, ok, planAgentEdit, runCommand, searchDoc } from "../src/index.ts";
import type { Actor, Block, Doc, Editor, Inline, Operation, Result } from "../src/index.ts";
import { createSuggestionMode } from "../src/suggest.ts";

const user: Actor = { kind: "user", id: "u" };
const peer: Actor = { kind: "user", id: "peer" };
const emoji = "\u{1F600}";
const [high, low] = [emoji[0]!, emoji[1]!];
const half = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const docOf = (...texts: string[]): Doc => ({ blocks: texts.map((text, i): Block => ({ id: `p${i}`, type: "paragraph", content: text ? [{ text }] : [] })) });
const textsOf = (doc: Doc) => doc.blocks.map((block) => contentText(block.content ?? []));
const errorOf = (result: Result<unknown>) => (result.ok ? undefined : result.error);

/** Each operation with one offset inside the emoji of "a😀b" (at 2), the field that gives it, and the same with a right one. */
const inside: readonly [name: string, field: string, at: (offset: number) => Operation][] = [
  ["insert_inline", "offset", (offset) => ({ type: "insert_inline", blockId: "p0", offset, inlines: [{ text: "-" }] })],
  ["split_block", "offset", (offset) => ({ type: "split_block", blockId: "p0", offset, newBlockId: "new" })],
  ["remove_inline that starts there", "offset", (offset) => ({ type: "remove_inline", blockId: "p0", offset, length: 4 - offset })],
  ["remove_inline that ends there", "length", (offset) => ({ type: "remove_inline", blockId: "p0", offset: 0, length: offset })],
  ["add_mark that starts there", "from", (offset) => ({ type: "add_mark", blockId: "p0", from: offset, to: 4, mark: { type: "bold" } })],
  ["add_mark that ends there", "to", (offset) => ({ type: "add_mark", blockId: "p0", from: 0, to: offset, mark: { type: "bold" } })],
  ["remove_mark that starts there", "from", (offset) => ({ type: "remove_mark", blockId: "p0", from: offset, to: 4, markType: "bold" })],
  ["remove_mark that ends there", "to", (offset) => ({ type: "remove_mark", blockId: "p0", from: 0, to: offset, markType: "bold" })],
];

describe("an edit made here with an offset inside an emoji", () => {
  const start = docOf(`a${emoji}b`);
  const custom = (op: Operation) => defineBlock({ type: "custom", spec: { kind: "atom" }, element: "x-custom", commands: { edit: () => ok({ ops: [op] }) } });
  const ways: readonly [name: string, run: (op: Operation) => Result<unknown>][] = [
    ["a transaction", (op) => applyTransaction(createState({ doc: start }), { ops: [op], actor: user })],
    ["a transaction in suggestion mode", (op) => applyTransaction(createState({ doc: start }), { ops: [op], actor: user }, { suggesting: createSuggestionMode(user, null) })],
    ["ops before a command", (op) => runCommand(createState({ doc: start }), "selectAll", undefined, user, { before: { ops: [op] } })],
    ["a custom block's command", (op) => createEditor({ doc: start, blocks: [custom(op)] }).run("edit")],
    ["an agent's patch", (op) => planAgentEdit(createState({ doc: start }), { kind: "patch", ops: [op], expectedBlocks: { p0: blockHash(start.blocks[0]!) } }, user)],
  ];
  for (const [way, run] of ways) {
    it.each(inside)(`is refused with the offsets around it: %s, in ${way}`, (_, field, at) => {
      const error = errorOf(run(at(2)));
      expect(error).toMatchObject({ code: "offset_inside_character", details: { blockId: "p0", field, offset: 2, before: 1, after: 3 } });
      expect(error!.message).toContain(`Offset 2 in block "p0" is inside the character "${emoji}"`);
      expect(error!.fix).toMatch(/ 1 .* 3 .*UTF-16/);
      for (const offset of [error!.details!.before, error!.details!.after] as number[]) expect(errorOf(run(at(offset)))).toBeUndefined();
    });
  }

  it("is refused in an agent's replace, which names the end that is wrong", () => {
    const state = createState({ doc: start });
    const replace = (from: number, to: number) => planAgentEdit(state, { kind: "replace", blockId: "p0", from, to, text: "x", expectedBlocks: { p0: blockHash(start.blocks[0]!) } }, user);
    expect(errorOf(replace(2, 4))).toMatchObject({ code: "offset_inside_character", details: { field: "from", offset: 2, before: 1, after: 3 } });
    expect(errorOf(replace(0, 2))).toMatchObject({ code: "offset_inside_character", details: { field: "to", offset: 2, before: 1, after: 3 } });
    expect(errorOf(replace(2, 2))).toMatchObject({ code: "offset_inside_character" });
    expect(replace(1, 3).ok).toBe(true);
  });

  it("reads the text as the edits before it in the transaction left it", () => {
    const ops: Operation[] = [
      { type: "insert_inline", blockId: "p0", offset: 0, inlines: [{ text: "xy" }] },
      { type: "remove_inline", blockId: "p0", offset: 0, length: 4 },
    ];
    expect(errorOf(applyTransaction(createState({ doc: start }), { ops, actor: user }))).toMatchObject({ code: "offset_inside_character", details: { opIndex: 1, offset: 4, before: 3, after: 5 } });
  });

  it("is allowed between the code points of a character made of several, which stay whole text", () => {
    for (const [text, offset] of [["\u{1F1E9}\u{1F1EA}", 2], ["\u{1F468}\u200D\u{1F469}", 2], ["\u{1F44D}\u{1F3FD}", 2], ["e\u0301", 1]] as const) {
      const result = applyTransaction(createState({ doc: docOf(text) }), { ops: [{ type: "insert_inline", blockId: "p0", offset, inlines: [{ text: "-" }] }], actor: user });
      expect(result.ok && textsOf(result.value.state.doc)).toEqual([text.slice(0, offset) + "-" + text.slice(offset)]);
    }
  });
});

describe("half an emoji in what comes in", () => {
  const insertion = (inlines: readonly Inline[]): Operation => ({ type: "insert_inline", blockId: "p0", offset: 1, inlines });

  it("is replaced in text, in the document and in the operation others get", () => {
    const result = applyTransaction(createState({ doc: docOf("ab") }), { ops: [insertion([{ text: `x${high}y` }]), { type: "insert_block", parentId: null, index: 1, block: { id: "q", type: "paragraph", content: [{ text: low }] } }], actor: user });
    if (!result.ok) throw new Error(result.error.message);
    expect(textsOf(result.value.state.doc)).toEqual(["ax\uFFFDyb", "\uFFFD"]);
    expect(JSON.stringify(result.value.transaction.ops)).not.toMatch(/\\ud[89a-f]/i);
  });

  it("joins its other half when both are in one insert with the same marks", () => {
    const result = applyOperation(docOf("ab"), insertion([{ text: high }, { text: low }]), defaultSchema);
    expect(result.ok && textsOf(result.value.doc)).toEqual([`a${emoji}b`]);
  });

  it("is refused in a new block's id, so two ids can't become one when they are stored", () => {
    const state = createState({ doc: docOf("ab") });
    for (const id of [`x${high}`, `x${low}`]) {
      const block: Block = { id, type: "paragraph", content: [] };
      const ops: Operation[] = [
        { type: "insert_block", parentId: null, index: 0, block },
        { type: "insert_block", parentId: null, index: 0, block: { id: "quote", type: "blockquote", children: [block] } },
        { type: "split_block", blockId: "p0", offset: 1, newBlockId: id },
      ];
      for (const op of ops) expect(errorOf(applyTransaction(state, { ops: [op], actor: user }))).toMatchObject({ code: "invalid_operation", details: { blockId: id } });
    }
  });

  it("is refused in a type, as every name the schema doesn't know", () => {
    const state = createState({ doc: docOf("ab") });
    const ops: Operation[] = [
      { type: "set_block", blockId: "p0", blockType: `t${high}` },
      { type: "add_mark", blockId: "p0", from: 0, to: 1, mark: { type: `m${high}` } },
      insertion([{ type: `a${high}` }]),
    ];
    for (const op of ops) expect(errorOf(applyTransaction(state, { ops: [op], actor: user }))?.code).toMatch(/^(schema_violation|read_only_content)$/);
  });

  it("finds nothing when searched for", () => {
    const found = searchDoc(docOf(`a${emoji}b`), { query: low });
    expect(found.ok && found.value.hits).toEqual([]);
  });
});

describe("a document that already holds half an emoji", () => {
  it("opens, with the half replaced, and its edits undo and redo", () => {
    const editor = createEditor({ doc: { blocks: [{ id: `old${high}`, type: "paragraph", content: [{ text: `a${high}b${low}` }] }, ...docOf("end").blocks] }, actor: user });
    const opened = editor.doc;
    expect(textsOf(opened)).toEqual(["a\uFFFDb\uFFFD", "end"]);
    const id = `old${high}`;
    const ops: Operation[] = [{ type: "remove_inline", blockId: id, offset: 1, length: 2 }, { type: "split_block", blockId: id, offset: 1, newBlockId: "new" }, { type: "remove_block", blockId: id }];
    for (const op of ops) expect(errorOf(editor.apply({ ops: [op], actor: user }))).toBeUndefined();
    const edited = editor.doc;
    while (editor.run("undo").ok);
    expect(editor.doc).toEqual(opened);
    while (editor.run("redo").ok);
    expect(editor.doc).toEqual(edited);
  });
});

describe("an operation that isn't checked, a peer's or a direct applyOperation", () => {
  it.each<[string, Operation, string[]]>([
    ["insert_inline", { type: "insert_inline", blockId: "p0", offset: 2, inlines: [{ text: "-" }] }, ["a\uFFFD-\uFFFDb"]],
    ["insert_inline of a half that fits", { type: "insert_inline", blockId: "p0", offset: 2, inlines: [{ text: low }] }, ["a\uFFFD\uFFFD\uFFFDb"]],
    ["split_block", { type: "split_block", blockId: "p0", offset: 2, newBlockId: "new" }, ["a\uFFFD", "\uFFFDb"]],
    ["remove_inline", { type: "remove_inline", blockId: "p0", offset: 0, length: 2 }, ["\uFFFDb"]],
    ["add_mark", { type: "add_mark", blockId: "p0", from: 2, to: 4, mark: { type: "bold" } }, ["a\uFFFD\uFFFDb"]],
    ["remove_mark that changes nothing", { type: "remove_mark", blockId: "p0", from: 2, to: 4, markType: "bold" }, [`a${emoji}b`]],
  ])("replaces both halves of a pair it cuts, as the shared document does: %s", (_, op, texts) => {
    const start = docOf(`a${emoji}b`);
    const direct = applyOperation(start, op, defaultSchema);
    expect(direct.ok && textsOf(direct.value.doc)).toEqual(texts);
    const remote = applyTransaction(createState({ doc: start }), { ops: [op], actor: peer }, { origin: "remote" });
    expect(remote.ok && textsOf(remote.value.state.doc)).toEqual(texts);
  });
});

describe("any session of edits at any offsets", () => {
  const textArb = fc.array(fc.constantFrom("a", "b ", emoji, "\u{1F468}\u200D\u{1F469}", high, low), { maxLength: 6 }).map((parts) => parts.join(""));
  const stepArb = fc.record({ who: fc.constantFrom("here" as const, "here" as const, "peer" as const, "undo" as const, "redo" as const), kind: fc.nat(4), block: fc.nat(99), at: fc.nat(99), size: fc.nat(4), text: textArb });

  function operation(doc: Doc, { kind, block, at, size, text }: { kind: number; block: number; at: number; size: number; text: string }, newBlockId: string): Operation {
    const target = doc.blocks[block % doc.blocks.length]!;
    const length = contentText(target.content!).length;
    const from = at % (length + 1);
    const to = Math.min(length, from + size);
    const blockId = target.id;
    if (kind === 0) return { type: "insert_inline", blockId, offset: from, inlines: [{ text }] };
    if (kind === 1) return { type: "remove_inline", blockId, offset: from, length: to - from };
    if (kind === 2) return { type: "add_mark", blockId, from, to, mark: { type: "bold" } };
    if (kind === 3) return { type: "remove_mark", blockId, from, to, markType: "bold" };
    return { type: "split_block", blockId, offset: from, newBlockId };
  }

  it("never leaves half an emoji, refuses exactly the edits made here that would cut one, and still undoes", () => {
    fc.assert(
      fc.property(fc.array(textArb, { minLength: 1, maxLength: 3 }), fc.array(stepArb, { maxLength: 25 }), (texts, steps) => {
        const editor: Editor = createEditor({ doc: docOf(...texts), actor: user });
        /** Undoes or redoes, and returns whether there is more to try: one that no longer fits is skipped. */
        const undoing = (name: string) => {
          const result = editor.run(name);
          if (!result.ok) expect(result.error.code).toMatch(/^(nothing_to_|(undo|redo)_conflict$)/);
          return result.ok || result.error.code.endsWith("_conflict");
        };
        steps.forEach((step, i) => {
          if (step.who === "undo" || step.who === "redo") undoing(step.who);
          else {
            const op = operation(editor.doc, step, `n${i}`);
            const text = contentText(findBlock(editor.doc, op.type === "insert_block" ? "" : op.blockId)!.content!);
            const offsets = op.type === "remove_inline" ? [op.offset, op.offset + op.length] : op.type === "add_mark" || op.type === "remove_mark" ? [op.from, op.to] : "offset" in op ? [op.offset] : [];
            const isCut = offsets.some((offset) => half.test(text.slice(0, offset)));
            const result = step.who === "peer" ? editor.applyRemote({ ops: [op], actor: peer }) : editor.apply({ ops: [op], actor: user });
            expect(result.ok ? undefined : result.error.code).toBe(step.who === "here" && isCut ? "offset_inside_character" : undefined);
          }
          for (const each of textsOf(editor.doc)) expect(each).not.toMatch(half);
        });
        for (let i = 0; undoing("undo"); i++) expect(i).toBeLessThan(100);
        for (const each of textsOf(editor.doc)) expect(each).not.toMatch(half);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
