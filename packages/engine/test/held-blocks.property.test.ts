// A run of operations edits the children (#643) and content (#776) lists it made itself in place. Anyone outside the run
// may keep a document, block or list they were given, so none of those may ever change. Everything
// given out here is frozen, which makes a stray write throw, and compared with a deep copy at the end.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyOperation, commandNames, createEditor, createState, defaultSchema, defineBlock, fail, findBlock, findBlockSuggestions, findPlace, invertOperations, ok, runCommand } from "../src/index.ts";
import type { Actor, Block, BlockCommandContext, BlockId, Doc, Editor, EditorState, Operation, Selection } from "../src/index.ts";
import { runOperation, startRun } from "../src/apply-operation.ts";
import { dropUnusedBytes } from "../src/block-id.ts";
import { blockOf, nextBlock, nextTextBlock, peekBlock, peekSiblings, previousBlock, previousTextBlock, shellOf, siblingsOf } from "../src/doc-index.ts";
import type { DocView } from "../src/doc-index.ts";
import { contentLength } from "../src/inline.ts";
import { createSuggestionMode } from "../src/suggest.ts";

const user: Actor = { kind: "user", id: "u" };
const peer: Actor = { kind: "user", id: "peer" };

/** Keeps every value it is given, frozen, with a deep copy, as JSON, of how it was. */
function createKeeper() {
  const kept: { readonly value: unknown; readonly copy: string }[] = [];
  const frozen = new Set<object>();
  const freeze = (value: unknown): void => {
    if (typeof value !== "object" || value === null || frozen.has(value)) return;
    frozen.add(value);
    Object.freeze(value);
    for (const item of Object.values(value)) freeze(item);
  };
  return {
    keep<T>(value: T): T {
      kept.push({ value, copy: JSON.stringify(value) });
      freeze(value);
      return value;
    },
    expectUnchanged(): void {
      for (const { value, copy } of kept) expect(JSON.stringify(value)).toBe(copy);
    },
  };
}
type Keeper = ReturnType<typeof createKeeper>;

/** A choice of numbers, taken one at a time; the same picks always give the same session. */
function chooser(picks: readonly number[]) {
  let next = 0;
  const number = () => picks[next++ % picks.length]! + next;
  return { number, of: <T>(items: readonly T[]): T => items[number() % items.length]! };
}
type Chooser = ReturnType<typeof chooser>;

// Documents of paragraphs, quotes, lists and tables, a few levels deep, with blocks of types the schema
// doesn't know anywhere, directly in lists too.
type Leaf = "paragraph" | "unknown text" | "unknown atom" | "table";
type Shape = Leaf | { readonly kind: "quote" | "list" | "unknown container"; readonly items: readonly Shape[] };
const leaf = fc.constantFrom<Leaf>("paragraph", "paragraph", "paragraph", "paragraph", "table", "unknown text", "unknown atom");
const { shape } = fc.letrec<{ shape: Shape }>((tie) => ({
  shape: fc.oneof(
    { maxDepth: 3, weight: 2, arbitrary: leaf },
    { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("quote" as const, "quote" as const, "list" as const, "list" as const, "unknown container" as const), items: fc.array(tie("shape"), { minLength: 1, maxLength: 4 }) }) },
    { weight: 1, arbitrary: fc.constant<Shape>({ kind: "unknown container", items: [] }) },
  ),
}));
const docArb: fc.Arbitrary<Doc> = fc.array(shape, { minLength: 1, maxLength: 6 }).map((shapes) => {
  let next = 0;
  const newId = () => `b${next++}`;
  const text = (type: string): Block => {
    const id = newId();
    return { id, type, content: [{ text: `text${id}` }] };
  };
  const build = (item: Shape): Block => {
    if (item === "paragraph") return text("paragraph");
    if (item === "unknown text") return text("future_text");
    if (item === "unknown atom") return { id: newId(), type: "future_atom" };
    if (item === "table") {
      const row = (): Block => ({ id: newId(), type: "table_row", children: [0, 1].map(() => ({ id: newId(), type: "table_cell", children: Array.from({ length: 1 + (next % 4) }, () => text("paragraph")) })) });
      return { id: newId(), type: "table", children: [row(), row()] };
    }
    if (item.kind === "quote") return { id: newId(), type: "blockquote", children: item.items.map(build) };
    if (item.kind === "unknown container") return { id: newId(), type: "future_box", children: item.items.map(build) };
    return { id: newId(), type: "bullet_list", children: item.items.map((child) => (child === "unknown text" ? build(child) : { id: newId(), type: "list_item", children: [text("paragraph"), ...(child === "paragraph" ? [] : [build(child)])] })) };
  };
  return { blocks: shapes.map(build) };
});
const picksArb = fc.array(fc.nat(9999), { minLength: 40, maxLength: 120 });

const blocksIn = (blocks: readonly Block[]): Block[] => blocks.flatMap((block) => [block, ...blocksIn(block.children ?? [])]);

function randomSelection(doc: Doc, choose: Chooser): Selection {
  const blocks = blocksIn(doc.blocks);
  const texts = blocks.filter((block) => block.content);
  if (texts.length === 0 || choose.number() % 3 === 0) return { kind: "blocks", blockIds: [0, 1, 2].map(() => choose.of(blocks).id) };
  const point = () => {
    const block = choose.of(texts);
    return { blockId: block.id, offset: choose.number() % (contentLength(block.content!) + 1) };
  };
  return { kind: "text", anchor: point(), head: point() };
}

/** An operation on random blocks. Often one that can't apply, so a run also stops halfway. */
function randomOperation(blocks: readonly Block[], choose: Chooser, newId: BlockId): Operation {
  const blockId = blocks.length > 0 ? choose.of(blocks).id : "none";
  const texts = blocks.filter((block) => block.content);
  const textId = texts.length > 0 ? choose.of(texts).id : "none";
  const parentId = choose.of([null, ...blocks.filter((block) => block.children).map((block) => block.id)]);
  switch (choose.number() % 10) {
    case 0:
      return { type: "remove_block", blockId };
    case 1:
      return { type: "move_block", blockId, parentId, index: choose.number() % 2 };
    case 2:
      return { type: "insert_block", parentId, index: 0, block: { id: newId, type: "blockquote", children: [{ id: `${newId}-text`, type: "paragraph", content: [{ text: "new" }] }] } };
    case 3:
      return { type: "split_block", blockId: textId, offset: choose.number() % 3, newBlockId: newId };
    case 4:
      return { type: "merge_block", blockId: textId, intoBlockId: texts.length > 0 ? choose.of(texts).id : "none" };
    case 5:
      return { type: "set_block", blockId, attrs: {} };
    case 6:
      return { type: "remove_inline", blockId: textId, offset: choose.number() % 4, length: choose.number() % 3 };
    case 7:
      return { type: "add_mark", blockId: textId, from: choose.number() % 3, to: 3, mark: { type: "bold" } };
    case 8:
      return { type: "remove_mark", blockId: textId, from: choose.number() % 3, to: 3, markType: "bold" };
    default:
      return { type: "insert_inline", blockId: textId, offset: choose.number() % 4, inlines: [{ text: "x" }, { type: "hard_break" }] };
  }
}

/** An editor whose custom commands keep the doc they get, in the middle of a transaction when it runs `before` ops. */
function editorKeeping(doc: Doc, keeper: Keeper, choose: Chooser): Editor {
  let isListening = false;
  const opsOn = (context: BlockCommandContext) => {
    keeper.keep(context.doc);
    return [0, 1, 2].map((i) => keeper.keep(randomOperation(blocksIn(context.doc.blocks), choose, `${context.createBlockId()}${i}`)));
  };
  const block = defineBlock({
    type: "keeping",
    spec: { kind: "atom" },
    element: "x-keeping",
    commands: {
      edit: (context) => ok({ ops: opsOn(context) }),
      refuse: (context) => (opsOn(context), fail("invalid_arguments", "Refused.", "Nothing.")),
      explode: (context) => {
        opsOn(context);
        throw new Error("boom");
      },
    },
  });
  const editor = createEditor({ doc: keeper.keep(doc), blocks: [block], actor: user });
  editor.subscribe((change) => {
    keeper.keep(change.transaction);
    keeper.keep(editor.doc);
    // Sometimes a listener makes a change of its own.
    if (isListening || choose.number() % 6 !== 0) return;
    isListening = true;
    editor.apply(keeper.keep({ ops: [randomOperation(blocksIn(editor.doc.blocks), choose, `l${choose.number()}`)], actor: user }));
    isListening = false;
  });
  return editor;
}

/**
 * What a command does from a state, or the error it throws, with new ids counted up. With `isCopying`
 * every operation copies the lists it changes, as all did before #643 and #776: a run sees none as its own.
 */
function outcomeOf(state: EditorState, name: string, args: Record<string, unknown> | undefined, isSuggesting: boolean, isCopying: boolean): unknown {
  let count = 0;
  const ids = vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation((bytes) => {
    // Each id takes 8 bytes.
    for (let at = 0; at < bytes!.byteLength; at += 8) {
      count++;
      for (let i = 0; i < 8; i++) (bytes as Uint8Array)[at + i] = Math.floor(count / 36 ** i) % 36;
    }
    return bytes;
  });
  dropUnusedBytes();
  const { has } = Set.prototype;
  const copying = isCopying
    ? vi.spyOn(Set.prototype, "has").mockImplementation(function (this: Set<unknown>, item: unknown) {
        return !Array.isArray(item) && has.call(this, item);
      })
    : undefined;
  try {
    const result = runCommand(state, name, args, user, { dryRun: true, time: 0, ...(isSuggesting ? { suggesting: createSuggestionMode(user, null) } : {}) });
    return result.ok ? { doc: result.value.state.doc, transaction: result.value.transaction } : result;
  } catch (error) {
    return String(error);
  } finally {
    copying?.mockRestore();
    ids.mockRestore();
    dropUnusedBytes();
  }
}

const builtIn: readonly [name: string, args?: Record<string, unknown>][] = [
  ["deleteSelection"],
  ["deleteBackward"],
  ["deleteForward"],
  ["replaceSelectedBlocks"],
  ["insertText", { text: "one\ntwo\nthree" }],
  ["toggleList", { type: "bullet_list" }],
  ["toggleList", { type: "ordered_list" }],
  ["indent"],
  ["outdent"],
  ["splitBlock"],
  ["setBlockType", { type: "heading", attrs: { level: 1 } }],
  ["toggleMark", { type: "bold" }],
  ["insertTable", { rows: 2, columns: 2 }],
  ["toggleCaption"],
  ["insertRowAfter"],
  ["deleteColumn"],
];

describe("documents, blocks and lists given out", () => {
  it("don't change when the block before, read with previousBlock, is a container this run emptied", () => {
    const quote: Block = { id: "quote", type: "blockquote", children: [{ id: "inside", type: "paragraph", content: [{ text: "in" }] }] };
    const run = startRun({ blocks: [quote, { id: "after", type: "paragraph", content: [{ text: "after" }] }] }, defaultSchema);
    expect(runOperation(run, { type: "remove_block", blockId: "inside" }).ok).toBe(true);
    const keeper = createKeeper();
    expect(keeper.keep(previousBlock(run.view, "after"))).toEqual({ ...quote, children: [] });
    expect(runOperation(run, { type: "move_block", blockId: "after", parentId: "quote", index: 0 }).ok).toBe(true);
    keeper.expectUnchanged();
  });

  it("only uses commands that exist", () => {
    for (const [name] of builtIn) expect(commandNames).toContain(name);
  });

  it("never change in a session of commands, edits, undo and redo, dry runs, refusals and remote changes", () => {
    fc.assert(
      fc.property(docArb, picksArb, (doc, picks) => {
        const keeper = createKeeper();
        const choose = chooser(picks);
        const editor = editorKeeping(doc, keeper, choose);
        const randomOps = (count: number) => Array.from({ length: count }, (_, i) => randomOperation(blocksIn(editor.doc.blocks), choose, `n${choose.number()}-${i}`));
        for (let step = 0; step < 8; step++) {
          keeper.keep(editor.doc);
          editor.apply(keeper.keep({ ops: [], actor: user, selectionAfter: randomSelection(editor.doc, choose) }));
          const [name, args] = choose.of(builtIn);
          switch (choose.number() % 9) {
            case 0:
              editor.run("undo");
              break;
            case 1:
              editor.run("redo");
              break;
            case 2:
              editor.applyRemote(keeper.keep({ ops: randomOps(1 + (choose.number() % 3)), actor: peer }));
              break;
            case 3:
              editor.apply(keeper.keep({ ops: randomOps(3), actor: user }));
              break;
            case 4: {
              editor.can(name, args);
              const dryRun = runCommand(editor.state, name, args, user, { dryRun: true });
              if (dryRun.ok) keeper.keep([dryRun.value.state.doc, dryRun.value.transaction]);
              break;
            }
            case 5: {
              const command = choose.of(["edit", "edit", "refuse", "explode"]);
              const result = editor.run(command, undefined, { before: keeper.keep({ ops: randomOps(1) }) });
              // The editor reports a throw while applying a custom command's ops, a write to something frozen included.
              if (!result.ok && command !== "explode") expect(result.error.code).not.toBe("command_failed");
              break;
            }
            case 6: {
              editor.run("setSuggesting", { on: choose.number() % 2 === 0 });
              const suggestions = [...new Set(findBlockSuggestions(editor.doc).map((found) => found.suggestion))];
              if (suggestions.length > 0) editor.run(choose.of(["acceptSuggestions", "rejectSuggestions"]), { suggestions });
              break;
            }
            default:
              editor.run(name, args);
          }
        }
        keeper.expectUnchanged();
      }),
      { numRuns: propertyRuns() },
    );
  });

  // The parts share the runs, so each has a time limit of its own.
  it.each([1, 2])("leave every command doing what it does when each operation copies the lists it changes, part %s", () => {
    fc.assert(
      fc.property(docArb, picksArb, (doc, picks) => {
        const choose = chooser(picks);
        for (let i = 0; i < 5; i++) {
          const [name, args] = choose.of(builtIn);
          const state = createState({ doc, selection: randomSelection(doc, choose) });
          for (const isSuggesting of [false, true]) expect(outcomeOf(state, name, args, isSuggesting, false), name).toEqual(outcomeOf(state, name, args, isSuggesting, true));
        }
      }),
      { numRuns: Math.ceil(propertyRuns() / 2) },
    );
  });

  it.each([1, 2])("never change when read in the middle of a run, which ends where applying each operation alone does, part %s", () => {
    fc.assert(
      fc.property(docArb, picksArb, (doc, picks) => {
        const keeper = createKeeper();
        const choose = chooser(picks);
        const run = startRun(keeper.keep(createState({ doc }).doc), defaultSchema);
        let alone: Doc = structuredClone(run.view.doc);
        const readers: ((view: DocView, id: BlockId) => unknown)[] = [(view) => view.doc, blockOf, contentOf, siblingsOf, nextBlock, previousBlock, nextTextBlock, previousTextBlock, (view) => siblingsOf(view, null)];
        const done: Operation[] = [];
        const apply = (op: Operation): void => {
          const applied = runOperation(run, op);
          const expected = applyOperation(alone, op, defaultSchema);
          expect(applied.ok).toBe(expected.ok);
          if (!applied.ok || !expected.ok) return;
          // History, listeners and sync keep the operation, with the blocks in it.
          done.push(keeper.keep(applied.value.op));
          expect(applied.value.op).toEqual(expected.value.operation);
          alone = expected.value.doc;
        };
        const read = (): void => {
          const ids = blocksInRun(run.view).map((block) => block.id);
          if (ids.length > 0 && choose.number() % 3 === 0) keeper.keep(choose.of(readers)(run.view, choose.of(ids)));
        };
        for (let i = 0; i < 15; i++) {
          apply(randomOperation(blocksInRun(run.view), choose, `n${i}`));
          read();
        }
        const inverse = invertOperations(done);
        if (!inverse.ok) throw new Error(inverse.error.message);
        for (const op of [...inverse.value, ...done]) {
          apply(op);
          read();
        }
        const checkIndex = (blocks: readonly Block[], parentId: BlockId | null): void =>
          blocks.forEach((block, index) => {
            expect(peekBlock(run.view, block.id)).toBe(block);
            if (block.children) checkIndex(block.children, block.id);
            expect(findPlace(alone, block.id)).toEqual({ parentId, index });
          });
        checkIndex(peekSiblings(run.view, null), null);
        expect(run.view.doc).toEqual(alone);
        for (const block of blocksIn(alone.blocks)) expect(findBlock(alone, block.id)).toBe(block);
        keeper.expectUnchanged();
      }),
      { numRuns: Math.ceil(propertyRuns() / 2) },
    );
  });
});

/** What `shellOf` lets a reader keep: not the children. */
function contentOf(view: DocView, id: BlockId): unknown {
  return shellOf(view, id)?.content;
}

/** The blocks of a run's doc, without counting as a read that keeps them. */
function blocksInRun(view: DocView): Block[] {
  return blocksIn(peekSiblings(view, null));
}
