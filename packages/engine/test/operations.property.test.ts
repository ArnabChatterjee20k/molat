import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyOperation,
  applyTransaction,
  canRunCommand,
  commandNames,
  contentText,
  createState,
  defaultSchema,
  findBlock,
  findPlace,
  findText,
  invertOperation,
  normalizeDoc,
  runCommand,
  undo,
  validateDoc,
} from "../src/index.ts";
import type { Actor, Block, BlockId, Doc, Inline, Mark, Operation, Selection } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { parse } from "./doc-text.ts";

/** A small seeded PRNG, so a failing fast-check seed reproduces exactly. */
function randomFrom(seed: number) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
  return {
    int: (max: number) => Math.floor(next() * (max + 1)),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
    chance: (p: number) => next() < p,
  };
}
type Random = ReturnType<typeof randomFrom>;

function allBlocks(doc: Doc): Block[] {
  const out: Block[] = [];
  const walk = (blocks: readonly Block[]) => {
    for (const block of blocks) {
      out.push(block);
      if (block.children) walk(block.children);
    }
  };
  walk(doc.blocks);
  return out;
}

const length = (block: Block) => (block.content ?? []).reduce((sum, inline) => sum + ("text" in inline ? inline.text.length : 1), 0);

/**
 * A random offset in a text block, not inside an emoji: cutting one replaces its halves for good, so
 * such an operation can't be inverted exactly (see text-boundaries.test.ts).
 */
function randomOffset(block: Block, r: Random, from = 0): number {
  const text = contentText(block.content!);
  const offset = from + r.int(text.length - from);
  return offset > 0 && offset < text.length && /^[\uDC00-\uDFFF]/.test(text.slice(offset)) ? offset + 1 : offset;
}

let idCounter = 0;
const freshId = () => `n${++idCounter}`;

const agent = { kind: "agent", id: "a1", model: "m1", runId: "r1" } as const;
const markChoices: Mark[] = [
  { type: "bold" },
  { type: "italic" },
  { type: "code" },
  { type: "link", attrs: { href: "a" } },
  { type: "link", attrs: { href: "b" } },
  { type: "subscript" },
  { type: "superscript" },
  { type: "comment", attrs: { thread: "t1" } },
  { type: "comment", attrs: { thread: "t2" } },
  { type: "insertion", attrs: { suggestion: "s1", author: agent } },
  { type: "deletion", attrs: { suggestion: "s1", author: agent } },
  { type: "deletion", attrs: { suggestion: "s2", author: { kind: "user", id: "u2" } } },
];

function randomInlines(r: Random): Inline[] {
  const out: Inline[] = [];
  const count = 1 + r.int(2);
  for (let i = 0; i < count; i++) {
    const marks = r.chance(0.5) ? [r.pick(markChoices)] : undefined;
    if (r.chance(0.2)) out.push({ type: r.pick(["hard_break", "mention"]), ...(marks ? { marks } : {}) });
    else out.push({ text: r.pick(["a", "bc", "😀", "xyz"]), ...(marks ? { marks } : {}) });
  }
  return out;
}

function randomBlock(r: Random): Block {
  if (r.chance(0.3)) {
    return { id: freshId(), type: "bullet_list", children: [{ id: freshId(), type: "list_item", children: [{ id: freshId(), type: "paragraph", content: randomInlines(r) }] }] };
  }
  if (r.chance(0.15)) return { id: freshId(), type: "horizontal_rule" };
  return { id: freshId(), type: r.pick(["paragraph", "heading"]), content: randomInlines(r) };
}

/** A random operation that is structurally valid for the doc (it may break the schema; applyOperation does not check that). */
function randomOperation(doc: Doc, r: Random): Operation | null {
  const blocks = allBlocks(doc);
  const texts = blocks.filter((block) => block.content);
  const containers = blocks.filter((block) => block.children);
  const kind = r.int(9);
  if (kind <= 1 && texts.length) {
    const block = r.pick(texts);
    return { type: "insert_inline", blockId: block.id, offset: randomOffset(block, r), inlines: randomInlines(r) };
  }
  if (kind === 2 && texts.length) {
    const block = r.pick(texts);
    const offset = randomOffset(block, r);
    return { type: "remove_inline", blockId: block.id, offset, length: randomOffset(block, r, offset) - offset };
  }
  if ((kind === 3 || kind === 4) && texts.length) {
    const block = r.pick(texts);
    const from = randomOffset(block, r);
    const to = randomOffset(block, r, from);
    const mark = r.pick(markChoices);
    if (kind === 3) return { type: "add_mark", blockId: block.id, from, to, mark };
    return { type: "remove_mark", blockId: block.id, from, to, markType: mark.type, ...(r.chance(0.3) && mark.attrs ? { attrs: mark.attrs } : {}) };
  }
  if (kind === 5) {
    const parent = r.chance(0.5) || containers.length === 0 ? null : r.pick(containers);
    const siblings = parent ? parent.children! : doc.blocks;
    return { type: "insert_block", parentId: parent ? parent.id : null, index: r.int(siblings.length), block: randomBlock(r) };
  }
  if (kind === 6 && blocks.length > 1) return { type: "remove_block", blockId: r.pick(blocks).id };
  if (kind === 7 && blocks.length > 1) {
    const block = r.pick(blocks);
    const within = new Set(allBlocks({ blocks: [block] }).map((b) => b.id));
    const targets = containers.filter((c) => !within.has(c.id));
    const parent = r.chance(0.5) || targets.length === 0 ? null : r.pick(targets);
    const place = findPlace(doc, block.id)!;
    const siblings = parent ? parent.children! : doc.blocks;
    const max = siblings.length - (place.parentId === (parent ? parent.id : null) ? 1 : 0);
    return { type: "move_block", blockId: block.id, parentId: parent ? parent.id : null, index: r.int(max) };
  }
  // applyOperation does not check the schema, so removals can empty the doc; then there is nothing to set.
  if (kind === 8 && blocks.length) {
    const block = r.pick(blocks);
    if (block.content) return { type: "set_block", blockId: block.id, blockType: r.pick(["paragraph", "heading"]), ...(r.chance(0.5) ? { attrs: r.chance(0.5) ? { level: 1 + r.int(5) } : {} } : {}) };
    return { type: "set_block", blockId: block.id, attrs: r.chance(0.5) ? { x: r.int(3) } : {} };
  }
  if (kind === 9 && texts.length) {
    if (texts.length > 1 && r.chance(0.5)) {
      const source = r.pick(texts);
      const target = r.pick(texts.filter((block) => block.id !== source.id));
      return { type: "merge_block", blockId: source.id, intoBlockId: target.id };
    }
    const block = r.pick(texts);
    return { type: "split_block", blockId: block.id, offset: randomOffset(block, r), newBlockId: freshId(), ...(r.chance(0.3) ? { newBlockType: "paragraph" } : {}), ...(r.chance(0.2) ? { newBlockAttrs: {} } : {}) };
  }
  return null;
}

const startDoc = (): Doc =>
  normalizeDoc(
    parse(
      '<h2>Title <b>bold</b></h2><p>one <i>two</i> <a href="a">link</a><br/>end</p><ul><li><p>item 😀</p><ul><li><p>nested</p></li></ul></li><li><p>second</p></li></ul><hr/><bq><p>quote</p></bq><pre>code</pre>',
    ).doc,
  );

function applyAll(doc: Doc, ops: readonly Operation[]): Doc {
  let current = doc;
  for (const op of ops) {
    const result = applyOperation(current, op, defaultSchema);
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
    current = result.value.doc;
  }
  return current;
}

/** Every block is found by id at its real place (checks the incrementally updated index). */
function expectIndexMatches(doc: Doc): void {
  const walk = (blocks: readonly Block[], parentId: BlockId | null) => {
    blocks.forEach((block, index) => {
      expect(findBlock(doc, block.id)).toBe(block);
      expect(findPlace(doc, block.id)).toEqual({ parentId, index });
      if (block.children) walk(block.children, block.id);
    });
  };
  walk(doc.blocks, null);
}

describe("operations (property)", () => {
  it("apply then invert gives back the original doc, for every op type", () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer({ min: 1, max: 25 }), (seed, steps) => {
        const r = randomFrom(seed);
        let doc = startDoc();
        for (let i = 0; i < steps; i++) {
          const op = randomOperation(doc, r);
          if (!op) continue;
          const applied = applyOperation(doc, op, defaultSchema);
          if (!applied.ok) throw new Error(`${applied.error.code}: ${applied.error.message} ${JSON.stringify(op)}`);
          const next = applied.value.doc;
          expect(normalizeDoc(next)).toEqual(next);
          // Filled-in ops survive JSON (sync sends them over the wire).
          const filled = JSON.parse(JSON.stringify(applied.value.operation)) as Operation;
          const inverse = invertOperation(filled);
          if (!inverse.ok) throw new Error(inverse.error.message);
          expect(applyAll(next, inverse.value)).toEqual(doc);
          expectIndexMatches(next);
          doc = next;
        }
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);

  it("a whole sequence undoes in reverse order", () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer({ min: 1, max: 40 }), (seed, steps) => {
        const r = randomFrom(seed);
        const original = startDoc();
        let doc = original;
        const filled: Operation[] = [];
        for (let i = 0; i < steps; i++) {
          const op = randomOperation(doc, r);
          if (!op) continue;
          const applied = applyOperation(doc, op, defaultSchema);
          if (!applied.ok) throw new Error(applied.error.message);
          doc = applied.value.doc;
          filled.push(applied.value.operation);
        }
        for (let i = filled.length - 1; i >= 0; i--) {
          const inverse = invertOperation(filled[i]!);
          if (!inverse.ok) throw new Error(inverse.error.message);
          doc = applyAll(doc, inverse.value);
        }
        expect(doc).toEqual(original);
        expectIndexMatches(doc);
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);
});

describe("commands (property)", () => {
  /** Slices a paste may bring, written like documents; their ids (b1, b2, ...) collide with the document's on purpose. */
  const pastedSlices: readonly (readonly Block[])[] = ["<p>x</p>", "<p>x<b>y</b></p><p>z</p>", "<ul><li><p>a</p></li></ul>", "<h2>t</h2><hr/>", "<hr/>", "<bq><p>q</p></bq><p>r</p>", "<pre>c</pre>"].map((text) => parse(text).doc.blocks);

  const user: Actor = { kind: "user", id: "u1" };
  const argsFor: Record<string, (r: Random, doc: Doc) => Record<string, unknown> | undefined> = {
    insertText: (r) => ({ text: r.pick(["a", "bc", "😀", "x\ny"]) }),
    toggleMark: (r) => ({ type: r.pick(["bold", "italic", "code", "subscript", "superscript"]) }),
    setMark: (r) => ({ type: "link", attrs: { href: r.pick(["a", "b"]) } }),
    removeMark: (r) => ({ type: r.pick(["bold", "link"]) }),
    setBlockType: (r) => r.pick([{ type: "paragraph" }, { type: "heading", attrs: { level: 2 } }, { type: "code_block" }]),
    toggleList: (r) => ({ type: r.pick(["bullet_list", "ordered_list", "task_list"]) }),
    toggleContainer: () => ({ type: "blockquote" }),
    setBlockAttrs: (r, doc) => ({ blockId: r.pick(allBlocks(doc)).id, attrs: { level: r.pick([1, 3, null]) } }),
    insertAtom: (r) => r.pick([{ type: "mention", attrs: { id: "u2" } }, { type: "math", attrs: { tex: "x^2" } }, { type: "horizontal_rule" }, { type: "math_block", attrs: { tex: "x" } }]),
    setColumns: (r) => ({ count: 1 + r.int(3) }),
    replaceText: (r, doc) => ({ ranges: findText(doc, r.pick(["a", "b", "e", "o"])), text: r.pick(["", "X", "long one"]) }),
    moveContent: (r, doc) => {
      const point = () => {
        const block = r.pick(allBlocks(doc).filter((candidate) => candidate.content));
        return { blockId: block.id, offset: r.int(length(block)) };
      };
      return { anchor: point(), head: point(), to: point(), isCopy: r.chance(0.3) };
    },
    insertContent: (r) => ({ blocks: r.pick(pastedSlices) }),
    acceptSuggestion: (r) => ({ suggestion: r.pick(["s1", "s2", "s3"]) }),
    rejectSuggestion: (r) => ({ suggestion: r.pick(["s1", "s2", "s3"]) }),
    acceptSuggestions: (r) => ({ suggestions: [r.pick(["s1", "s2", "s3"]), r.pick(["s1", "s2", "s3"])] }),
    rejectSuggestions: (r) => ({ suggestions: [r.pick(["s1", "s2", "s3"]), r.pick(["s1", "s2", "s3"])] }),
    addComment: (r) => ({ thread: r.pick(["t1", "t2"]) }),
    removeComment: (r) => ({ thread: r.pick(["t1", "t2"]) }),
    insertCell: (r, doc) => ({ tableId: allBlocks(doc).find((block) => block.type === "table")?.id ?? "none", row: r.int(3), column: r.int(3) }),
    setColumnWidth: (r) => ({ width: r.pick([120, null]) }),
  };

  /** The start doc with suggestions s1 (a replacement), s2 and s3, and comment t1, on its text. */
  function reviewedStartDoc(): Doc {
    const doc = startDoc();
    const texts = allBlocks(doc).filter((block) => block.content);
    const [title, para, item, , , quote] = texts.map((block) => block.id);
    return applyAll(doc, [
      { type: "add_mark", blockId: title!, from: 0, to: 5, mark: { type: "insertion", attrs: { suggestion: "s1", author: agent } } },
      { type: "add_mark", blockId: para!, from: 4, to: 7, mark: { type: "deletion", attrs: { suggestion: "s1", author: agent } } },
      { type: "add_mark", blockId: para!, from: 0, to: 7, mark: { type: "comment", attrs: { thread: "t1" } } },
      { type: "add_mark", blockId: item!, from: 0, to: 4, mark: { type: "deletion", attrs: { suggestion: "s2", author: { ...user } } } },
      { type: "add_mark", blockId: quote!, from: 1, to: 4, mark: { type: "insertion", attrs: { suggestion: "s3", author: { ...user } } } },
    ]);
  }

  /** The doc without comment anchors, which undo leaves alone. */
  function withoutComments(doc: Doc): Doc {
    const strip = (block: Block): Block => ({
      ...block,
      ...(block.content ? { content: block.content.map((inline) => ({ ...inline, marks: (inline.marks ?? []).filter((mark) => mark.type !== "comment") })) } : {}),
      ...(block.children ? { children: block.children.map(strip) } : {}),
    });
    return normalizeDoc({ blocks: doc.blocks.map(strip) });
  }

  function randomSelection(doc: Doc, r: Random): Selection {
    const texts = allBlocks(doc).filter((block) => block.content);
    const point = () => {
      const block = r.pick(texts);
      return { blockId: block.id, offset: r.int(length(block)) };
    };
    const anchor = point();
    return { kind: "text", anchor, head: r.chance(0.6) ? anchor : point() };
  }

  it("keep the doc valid, and undoing every step restores the start", () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer({ min: 1, max: 30 }), (seed, steps) => {
        const r = randomFrom(seed);
        const start = createState({ doc: reviewedStartDoc() });
        let state = start;
        let time = 0;
        let commentCommandRan = false;
        for (let i = 0; i < steps; i++) {
          const selection = randomSelection(state.doc, r);
          const moved = applyTransaction(state, { ops: [], actor: user, selectionAfter: selection });
          if (!moved.ok) throw new Error(moved.error.message);
          state = moved.value.state;
          const name = r.pick(commandNames.filter((n) => n !== "undo" && n !== "redo"));
          const args = argsFor[name]?.(r, state.doc);
          if (Array.isArray(args?.ranges) && args.ranges.length === 0) continue;
          const possible = canRunCommand(state, name, args, user);
          time += 1000;
          const result = runCommand(state, name, args, user, { time });
          expect(result.ok, `${name} ${JSON.stringify(args)}: ${result.ok ? "" : result.error.code + " " + result.error.message}`).toBe(possible);
          if (!result.ok) {
            expect(["command_not_applicable", ...(name === "insertCell" ? ["block_not_found"] : []), "schema_violation", "suggestion_not_found", "thread_not_found"]).toContain(result.error.code);
            continue;
          }
          state = result.value.state;
          if (name === "addComment" || name === "removeComment") commentCommandRan = true;
          const valid = validateDoc(state.doc, state.schema);
          expect(valid.ok, valid.ok ? "" : `${name}: ${valid.error.message}`).toBe(true);
          expectIndexMatches(state.doc);
        }
        // Bounded, so a step that never leaves the stack fails the test instead of hanging it.
        for (let guard = 0; ; guard++) {
          expect(guard).toBeLessThan(500);
          const undone = undo(state, user, { time: (time += 1000) });
          if (!undone.ok) {
            expect(undone.error.code).toBe("nothing_to_undo");
            break;
          }
          state = undone.value.state;
        }
        // Comment commands are outside undo, so anchors may differ once one ran; otherwise the whole doc is back.
        if (commentCommandRan) expect(withoutComments(state.doc)).toEqual(withoutComments(start.doc));
        else expect(state.doc).toEqual(start.doc);
      }),
      {
        numRuns: propertyRuns(),
        // Taking back an outdent that moved a line below text after its list, once later steps there were undone (#828).
        // Taking a comment away in columns of which one was left.
        examples: [[1900546605, 30], [175330419, 22]],
      },
    );
  }, 120_000);
});
