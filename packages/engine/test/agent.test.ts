import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { agentLimits, blockHash, createEditor, createState, findBlock, findSuggestions, planAgentEdit, readDoc, runAgentEdit, runCommand, searchDoc, topLevelHash, undo } from "../src/index.ts";
import type { Block, BlockSuggestion, Doc, EditorState, Inline, Mark, MolatError, Result } from "../src/index.ts";

const agent = { kind: "agent", id: "writer", model: "test-model", runId: "run-1" } as const;

function sampleDoc(): Doc {
  return {
    blocks: [
      { id: "h1", type: "heading", attrs: { level: 1 }, content: [{ text: "Launch post" }] },
      { id: "p1", type: "paragraph", content: [{ text: "Offline sync is " }, { text: "here", marks: [{ type: "bold" }] }, { text: "." }] },
      {
        id: "list",
        type: "bullet_list",
        children: [
          { id: "li1", type: "list_item", children: [{ id: "lp1", type: "paragraph", content: [{ text: "Fast" }] }] },
          { id: "li2", type: "list_item", children: [{ id: "lp2", type: "paragraph", content: [{ text: "Safe and fast" }] }] },
        ],
      },
      { id: "p2", type: "paragraph", content: [{ text: "Ask " }, { type: "mention", attrs: { id: "u1", label: "Ana" } }, { text: " for a demo." }] },
    ],
  };
}

function stateOf(doc: Doc = sampleDoc()): EditorState {
  return createState({ doc });
}

function hashOf(state: EditorState, id: string): string {
  return blockHash(findBlock(state.doc, id)!);
}

function errorOf<T>(result: Result<T>): MolatError {
  if (result.ok) throw new Error("expected a failure");
  return result.error;
}

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function timed<T>(run: () => T): { value: T; ms: number } {
  run(); // warm-up
  const { ms, value } = timeFastest(run);
  return { value, ms };
}

describe("readDoc", () => {
  it("reads every block in document order with its place, hash and text", () => {
    const state = stateOf();
    const read = valueOf(readDoc(state.doc));
    expect(read.blocks.map((block) => block.id)).toEqual(["h1", "p1", "list", "li1", "lp1", "li2", "lp2", "p2"]);
    expect(read.next).toBeUndefined();
    expect(read.rootHash).toBe(topLevelHash(state.doc));
    const lp2 = read.blocks.find((block) => block.id === "lp2")!;
    expect(lp2).toMatchObject({ type: "paragraph", parentId: "li2", index: 0, text: "Safe and fast", hash: hashOf(state, "lp2") });
    expect(read.blocks.find((block) => block.id === "list")).toMatchObject({ parentId: null, index: 2, children: ["li1", "li2"] });
    expect(read.blocks.find((block) => block.id === "p2")!.text).toBe("Ask ￼ for a demo.");
  });

  it("pages with after and limit", () => {
    const doc = sampleDoc();
    const first = valueOf(readDoc(doc, { limit: 3 }));
    expect(first.blocks.map((block) => block.id)).toEqual(["h1", "p1", "list"]);
    expect(first.next).toBe("list");
    const second = valueOf(readDoc(doc, { after: first.next!, limit: 3 }));
    expect(second.blocks.map((block) => block.id)).toEqual(["li1", "lp1", "li2"]);
    const last = valueOf(readDoc(doc, { after: second.next!, limit: 3 }));
    expect(last.blocks.map((block) => block.id)).toEqual(["lp2", "p2"]);
    expect(last.next).toBeUndefined();
  });

  it("pages from a nested block, from a last child and from the last block", () => {
    const doc = sampleDoc();
    expect(valueOf(readDoc(doc, { after: "lp1" })).blocks.map((block) => block.id)).toEqual(["li2", "lp2", "p2"]);
    expect(valueOf(readDoc(doc, { after: "lp2" })).blocks.map((block) => block.id)).toEqual(["p2"]);
    expect(valueOf(readDoc(doc, { after: "li1" })).blocks.map((block) => block.id)).toEqual(["lp1", "li2", "lp2", "p2"]);
    expect(valueOf(readDoc(doc, { after: "p2" })).blocks).toEqual([]);
    expect(valueOf(readDoc(doc, { after: "li2", limit: 1 })).blocks[0]).toMatchObject({ id: "lp2", parentId: "li2", index: 0 });
  });

  it("reading a whole document page by page returns every block once, in order", () => {
    const doc: Doc = {
      blocks: Array.from({ length: 40 }, (_, i): Block => ({
        id: `l${i}`,
        type: "bullet_list",
        children: [{ id: `i${i}`, type: "list_item", children: [{ id: `p${i}`, type: "paragraph", content: [{ text: `item ${i}` }] }] }],
      })),
    };
    const whole = valueOf(readDoc(doc, { limit: 500 })).blocks.map((block) => block.id);
    const paged: string[] = [];
    let after: string | undefined;
    do {
      const page = valueOf(readDoc(doc, { limit: 7, ...(after !== undefined ? { after } : {}) }));
      paged.push(...page.blocks.map((block) => block.id));
      after = page.next;
    } while (after !== undefined);
    expect(paged).toEqual(whole);
    expect(whole).toHaveLength(120);
  });

  it("reads blocks by id and lists the ids it did not find, including built-in object names", () => {
    const read = valueOf(readDoc(sampleDoc(), { blockIds: ["p2", "gone", "constructor", "__proto__"] }));
    expect(read.blocks.map((block) => block.id)).toEqual(["p2"]);
    expect(read.missing).toEqual(["gone", "constructor", "__proto__"]);
  });

  it("shows each block's pending block suggestion, so an agent sees a suggested join, split, type change or new block (#562)", () => {
    const author = { kind: "user", id: "u1" } as const;
    const join: BlockSuggestion = { kind: "join", suggestion: "s1", author };
    const split: BlockSuggestion = { kind: "split", suggestion: "s2", author, from: "p1" };
    const set: BlockSuggestion = { kind: "set", suggestion: "s3", author, previous: { blockType: "heading", attrs: { level: 2 } } };
    const doc: Doc = {
      blocks: [
        { id: "p1", type: "paragraph", content: [{ text: "a" }] },
        { id: "p2", type: "paragraph", content: [{ text: "b" }], suggestion: join },
        { id: "p3", type: "paragraph", content: [{ text: "c" }], suggestion: split },
        { id: "p4", type: "paragraph", content: [{ text: "d" }], suggestion: set },
      ],
    };
    const read = valueOf(readDoc(doc));
    expect(read.blocks.map((block) => block.suggestion)).toEqual([undefined, join, split, set]);
    expect(read.blocks[0]).not.toHaveProperty("suggestion");
    expect(valueOf(readDoc(doc, { blockIds: ["p3"] })).blocks[0]!.suggestion).toEqual(split);
  });

  it("shows only the documented fields of a block suggestion, whatever else is stored (#681)", () => {
    const join: BlockSuggestion = { kind: "join", suggestion: "s1", author: { kind: "user", id: "u1" } };
    const stored = { ...join, note: "kept by a newer client" } as BlockSuggestion;
    const doc: Doc = { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "a" }] }, { id: "p2", type: "paragraph", content: [{ text: "b" }], suggestion: stored }] };
    expect(valueOf(readDoc(doc)).blocks[1]!.suggestion).toStrictEqual(join);
  });

  it("refuses malformed reads with invalid_request, too_large or block_not_found", () => {
    const doc = sampleDoc();
    expect(errorOf(readDoc(doc, { blockIds: ["p1"], limit: 2 })).code).toBe("invalid_request");
    expect(errorOf(readDoc(doc, { limit: 0 })).code).toBe("invalid_request");
    expect(errorOf(readDoc(doc, { limit: 1.5 })).code).toBe("invalid_request");
    expect(errorOf(readDoc(doc, { blockIds: [1] })).code).toBe("invalid_request");
    expect(errorOf(readDoc(doc, null as never)).code).toBe("invalid_request");
    expect(errorOf(readDoc(doc, { after: "gone" })).code).toBe("block_not_found");
    const tooMany = Array.from({ length: agentLimits.readBlocks + 1 }, (_, i) => `b${i}`);
    expect(errorOf(readDoc(doc, { blockIds: tooMany })).code).toBe("too_large");
  });
});

describe("searchDoc", () => {
  it("finds text in either case by default, with offsets, hashes and a snippet", () => {
    const state = stateOf();
    const { hits, truncated } = valueOf(searchDoc(state.doc, { query: "FAST" }));
    expect(truncated).toBe(false);
    expect(hits).toEqual([
      { blockId: "lp1", from: 0, to: 4, hash: hashOf(state, "lp1"), snippet: "Fast" },
      { blockId: "lp2", from: 9, to: 13, hash: hashOf(state, "lp2"), snippet: "Safe and fast" },
    ]);
    expect(valueOf(searchDoc(state.doc, { query: "Fast", caseSensitive: true })).hits.map((hit) => hit.blockId)).toEqual(["lp1"]);
  });

  it("counts an inline atom as one unit and finds text across marks", () => {
    const doc = sampleDoc();
    expect(valueOf(searchDoc(doc, { query: "for a demo" })).hits[0]).toMatchObject({ blockId: "p2", from: 6, to: 16 });
    expect(valueOf(searchDoc(doc, { query: "is here." })).hits[0]).toMatchObject({ blockId: "p1", from: 13, to: 21 });
  });

  it("keeps offsets right after a letter whose lower case is longer", () => {
    const doc: Doc = { blocks: [{ id: "p", type: "paragraph", content: [{ text: "İİ x" }] }] };
    expect(valueOf(searchDoc(doc, { query: "X" })).hits[0]).toMatchObject({ from: 3, to: 4 });
  });

  it("finds text in either case for letters outside the Basic Multilingual Plane, with offsets in UTF-16 units", () => {
    // U+10400 and U+10428 are the Deseret capital and small letter long I: two units each.
    const doc: Doc = { blocks: [{ id: "p", type: "paragraph", content: [{ text: "x \u{10400}\u{10401} y" }] }] };
    expect(valueOf(searchDoc(doc, { query: "\u{10428}\u{10429}" })).hits[0]).toMatchObject({ from: 2, to: 6 });
    expect(valueOf(searchDoc(doc, { query: "\u{10428}", caseSensitive: true })).hits).toEqual([]);
    expect(valueOf(searchDoc(doc, { query: "Y" })).hits[0]).toMatchObject({ from: 7, to: 8 });
  });

  it("returns hits that do not overlap, and stops at the limit", () => {
    const doc: Doc = { blocks: [{ id: "p", type: "paragraph", content: [{ text: "aaaaa" }] }] };
    expect(valueOf(searchDoc(doc, { query: "aa" })).hits.map((hit) => hit.from)).toEqual([0, 2]);
    const limited = valueOf(searchDoc(doc, { query: "a", limit: 2 }));
    expect(limited.hits).toHaveLength(2);
    expect(limited.truncated).toBe(true);
  });

  it("refuses empty, long or malformed queries", () => {
    const doc = sampleDoc();
    expect(errorOf(searchDoc(doc, { query: "" })).code).toBe("invalid_request");
    expect(errorOf(searchDoc(doc, { query: 3 })).code).toBe("invalid_request");
    expect(errorOf(searchDoc(doc, { query: "x", caseSensitive: "yes" })).code).toBe("invalid_request");
    expect(errorOf(searchDoc(doc, { query: "x", limit: agentLimits.searchHits + 1 })).code).toBe("invalid_request");
    expect(errorOf(searchDoc(doc, { query: "x".repeat(agentLimits.searchQuery + 1) })).code).toBe("too_large");
  });
});

describe("insert", () => {
  it("inserts after an anchor, gives fresh ids to blocks without one, and returns them with hashes", () => {
    const state = stateOf();
    const result = valueOf(
      runAgentEdit(
        state,
        {
          kind: "insert",
          at: { after: "p1" },
          blocks: [
            { type: "paragraph", content: [{ text: "New" }] },
            { type: "bullet_list", children: [{ type: "list_item", children: [{ type: "paragraph", content: [{ text: "item" }] }] }] },
          ],
          expectedBlocks: { p1: hashOf(state, "p1") },
        },
        agent,
      ),
    );
    const top = result.state.doc.blocks;
    expect(top.map((block) => block.type)).toEqual(["heading", "paragraph", "paragraph", "bullet_list", "bullet_list", "paragraph"]);
    const inserted = [top[2]!, top[3]!, top[3]!.children![0]!, top[3]!.children![0]!.children![0]!];
    for (const block of inserted) {
      expect(block.id).toMatch(/^[0-9a-z]{8}$/);
      expect(result.blocks.find((view) => view.id === block.id)?.hash).toBe(blockHash(block));
    }
    expect(result.transaction.actor).toEqual(agent);
    expect(result.dryRun).toBe(false);
    expect(result.rootHash).toBe(topLevelHash(result.state.doc));
  });

  it("inserts before an anchor and at a parent's index guarded by the parent's hash", () => {
    const state = stateOf();
    const before = valueOf(runAgentEdit(state, { kind: "insert", at: { before: "h1" }, blocks: [{ id: "intro", type: "paragraph", content: [] }], expectedBlocks: { h1: hashOf(state, "h1") } }, agent));
    expect(before.state.doc.blocks[0]!.id).toBe("intro");
    const item = { id: "li3", type: "list_item", children: [{ id: "lp3", type: "paragraph", content: [{ text: "Small" }] }] };
    const atIndex = valueOf(runAgentEdit(state, { kind: "insert", at: { parentId: "list", index: 2 }, blocks: [item], expectedBlocks: { list: hashOf(state, "list") } }, agent));
    expect(findBlock(atIndex.state.doc, "list")!.children!.map((child) => child.id)).toEqual(["li1", "li2", "li3"]);
    expect(atIndex.blocks.map((block) => block.id)).toEqual(["list", "li3", "lp3"]);
    const top = valueOf(runAgentEdit(state, { kind: "insert", at: { parentId: null, index: 4 }, blocks: [{ id: "end", type: "paragraph", content: [] }], expectedBlocks: { $root: topLevelHash(state.doc) } }, agent));
    expect(top.state.doc.blocks.at(-1)!.id).toBe("end");
  });

  it("needs the hash of the anchor, or of the parent of an index", () => {
    const state = stateOf();
    const missingAnchor = errorOf(runAgentEdit(state, { kind: "insert", at: { after: "p1" }, blocks: [{ type: "paragraph", content: [] }], expectedBlocks: {} }, agent));
    expect(missingAnchor.code).toBe("expected_blocks_missing");
    expect(missingAnchor.details).toEqual({ blockIds: ["p1"] });
    expect(missingAnchor.fix).toBeTruthy();
    const missingRoot = errorOf(runAgentEdit(state, { kind: "insert", at: { parentId: null, index: 0 }, blocks: [{ type: "paragraph", content: [] }], expectedBlocks: {} }, agent));
    expect(missingRoot.details).toEqual({ blockIds: ["$root"] });
  });

  it("fails with version_conflict, carrying the current block, when the anchor changed", () => {
    const state = stateOf();
    const staleHash = hashOf(state, "p1");
    const edited = valueOf(runAgentEdit(state, { kind: "replace", blockId: "p1", text: "Changed", expectedBlocks: { p1: staleHash } }, { kind: "user", id: "u" }));
    const conflict = errorOf(runAgentEdit(edited.state, { kind: "insert", at: { after: "p1" }, blocks: [{ type: "paragraph", content: [] }], expectedBlocks: { p1: staleHash } }, agent));
    expect(conflict.code).toBe("version_conflict");
    expect(conflict.details).toMatchObject({ blockId: "p1", expected: staleHash, block: findBlock(edited.state.doc, "p1") });
  });

  it("reports schema and id problems with the engine's codes", () => {
    const state = stateOf();
    const expectedBlocks = { p1: hashOf(state, "p1") };
    expect(errorOf(runAgentEdit(state, { kind: "insert", at: { after: "p1" }, blocks: [{ type: "list_item", children: [] }], expectedBlocks }, agent)).code).toBe("schema_violation");
    expect(errorOf(runAgentEdit(state, { kind: "insert", at: { after: "p1" }, blocks: [{ id: "p2", type: "paragraph", content: [] }], expectedBlocks }, agent)).code).toBe("duplicate_block_id");
    expect(errorOf(runAgentEdit(state, { kind: "insert", at: { after: "p1" }, blocks: [], expectedBlocks }, agent)).code).toBe("invalid_request");
    expect(errorOf(runAgentEdit(state, { kind: "insert", at: { after: "p1", before: "h1" }, blocks: [{ type: "paragraph", content: [] }], expectedBlocks: { ...expectedBlocks, h1: hashOf(state, "h1") } }, agent)).code).toBe("invalid_request");
  });

  it("applies through an editor, attributed to the agent, and the agent's undo takes it back", () => {
    const editor = createEditor({ doc: sampleDoc(), actor: { kind: "user", id: "u" } });
    const plan = valueOf(planAgentEdit(editor.state, { kind: "insert", at: { after: "p2" }, blocks: [{ type: "paragraph", content: [{ text: "Agent line" }] }], expectedBlocks: { p2: hashOf(editor.state, "p2") } }, agent));
    expect(plan.expectedBlocks).toEqual({ p2: hashOf(editor.state, "p2") });
    valueOf(editor.apply(plan));
    expect(editor.doc.blocks).toHaveLength(5);
    const undone = valueOf(undo(editor.state, agent));
    expect(undone.state.doc).toEqual(createState({ doc: sampleDoc() }).doc);
  });
});

describe("replace", () => {
  it("replaces a whole text block by default", () => {
    const state = stateOf();
    const result = valueOf(runAgentEdit(state, { kind: "replace", blockId: "lp1", text: "Quick", expectedBlocks: { lp1: hashOf(state, "lp1") } }, agent));
    expect(findBlock(result.state.doc, "lp1")!.content).toEqual([{ text: "Quick" }]);
    expect(result.blocks).toEqual([expect.objectContaining({ id: "lp1", text: "Quick", hash: hashOf(result.state, "lp1") })]);
  });

  it("replaces a range, and text takes the marks of the first replaced unit", () => {
    const state = stateOf();
    const result = valueOf(runAgentEdit(state, { kind: "replace", blockId: "p1", from: 16, to: 20, text: "ready", expectedBlocks: { p1: hashOf(state, "p1") } }, agent));
    expect(findBlock(result.state.doc, "p1")!.content).toEqual([{ text: "Offline sync is " }, { text: "ready", marks: [{ type: "bold" }] }, { text: "." }]);
  });

  describe("starting inside someone else's suggestion (#385)", () => {
    const user = { kind: "user", id: "u1" } as const;
    const ins: Mark = { type: "insertion", attrs: { suggestion: "s1", author: { kind: "user", id: "u1" } } };
    const del: Mark = { type: "deletion", attrs: { suggestion: "s1", author: { kind: "user", id: "u1" } } };
    const bold: Mark = { type: "bold" };
    const comment: Mark = { type: "comment", attrs: { thread: "t1" } };
    const replaced = (content: Inline[]) => {
      const state = stateOf({ blocks: [{ id: "p1", type: "paragraph", content }] });
      return valueOf(runAgentEdit(state, { kind: "replace", blockId: "p1", from: 1, to: 3, text: "XY", expectedBlocks: { p1: hashOf(state, "p1") } }, agent)).state;
    };
    const resolved = (state: EditorState, command: "acceptSuggestion" | "rejectSuggestion") => {
      const result = valueOf(runCommand(state, command, { suggestion: "s1" }, user));
      return findBlock(result.state.doc, "p1")!.content;
    };

    it("does not put the agent's text in the user's insertion", () => {
      const state = replaced([{ text: "ab", marks: [bold, ins] }, { text: "cd" }]);
      expect(findBlock(state.doc, "p1")!.content).toEqual([{ text: "a", marks: [bold, ins] }, { text: "XY", marks: [bold] }, { text: "d" }]);
      expect(findSuggestions(state.doc).map((s) => s.insertions)).toEqual([[{ blockId: "p1", from: 0, to: 1 }]]);
      expect(resolved(state, "rejectSuggestion")).toEqual([{ text: "XY", marks: [bold] }, { text: "d" }]);
    });

    it("does not put the agent's text in the user's deletion", () => {
      const state = replaced([{ text: "ab", marks: [del] }, { text: "cd" }]);
      expect(findBlock(state.doc, "p1")!.content).toEqual([{ text: "a", marks: [del] }, { text: "XYd" }]);
      expect(findSuggestions(state.doc).map((s) => s.deletions)).toEqual([[{ blockId: "p1", from: 0, to: 1 }]]);
      expect(resolved(state, "acceptSuggestion")).toEqual([{ text: "XYd" }]);
    });

    it("keeps a comment anchor on the first replaced unit, as other marks", () => {
      const state = replaced([{ text: "abcd", marks: [comment, ins] }]);
      expect(findBlock(state.doc, "p1")!.content).toEqual([{ text: "a", marks: [comment, ins] }, { text: "XY", marks: [comment] }, { text: "d", marks: [comment, ins] }]);
    });
  });

  it("replaces with content, and deletes with empty text", () => {
    const state = stateOf();
    const expectedBlocks = { lp2: hashOf(state, "lp2") };
    const content = valueOf(runAgentEdit(state, { kind: "replace", blockId: "lp2", from: 0, to: 4, content: [{ text: "Secure", marks: [{ type: "italic" }] }], expectedBlocks }, agent));
    expect(findBlock(content.state.doc, "lp2")!.content).toEqual([{ text: "Secure", marks: [{ type: "italic" }] }, { text: " and fast" }]);
    const removed = valueOf(runAgentEdit(state, { kind: "replace", blockId: "lp2", from: 4, to: 13, text: "", expectedBlocks }, agent));
    expect(findBlock(removed.state.doc, "lp2")!.content).toEqual([{ text: "Safe" }]);
  });

  it("chains from a search hit without another read", () => {
    const state = stateOf();
    const hit = valueOf(searchDoc(state.doc, { query: "demo" })).hits[0]!;
    const result = valueOf(runAgentEdit(state, { kind: "replace", blockId: hit.blockId, from: hit.from, to: hit.to, text: "walkthrough", expectedBlocks: { [hit.blockId]: hit.hash } }, agent));
    expect(findBlock(result.state.doc, "p2")!.content!.at(-1)).toEqual({ text: " for a walkthrough." });
  });

  it("refuses bad ranges, containers and ambiguous input", () => {
    const state = stateOf();
    const p1 = { p1: hashOf(state, "p1") };
    expect(errorOf(runAgentEdit(state, { kind: "replace", blockId: "p1", from: 5, to: 2, text: "x", expectedBlocks: p1 }, agent)).code).toBe("offset_out_of_range");
    expect(errorOf(runAgentEdit(state, { kind: "replace", blockId: "p1", to: 999, text: "x", expectedBlocks: p1 }, agent)).code).toBe("offset_out_of_range");
    expect(errorOf(runAgentEdit(state, { kind: "replace", blockId: "p1", text: "x", content: [], expectedBlocks: p1 }, agent)).code).toBe("invalid_request");
    expect(errorOf(runAgentEdit(state, { kind: "replace", blockId: "list", text: "x", expectedBlocks: { list: hashOf(state, "list") } }, agent)).code).toBe("not_a_text_block");
    expect(errorOf(runAgentEdit(state, { kind: "replace", blockId: "p1", text: "x", expectedBlocks: {} }, agent)).code).toBe("expected_blocks_missing");
  });
});

describe("patch", () => {
  it("applies contract operations as one transaction", () => {
    const state = stateOf();
    const result = valueOf(
      runAgentEdit(
        state,
        { kind: "patch", ops: [{ type: "set_block", blockId: "h1", attrs: { level: 2 } }, { type: "remove_block", blockId: "p2" }], expectedBlocks: { h1: hashOf(state, "h1"), p2: hashOf(state, "p2") } },
        agent,
      ),
    );
    expect(findBlock(result.state.doc, "h1")!.attrs).toEqual({ level: 2 });
    expect(findBlock(result.state.doc, "p2")).toBeUndefined();
    expect(result.transaction.ops[1]).toMatchObject({ type: "remove_block", removed: { parentId: null, index: 3 } });
  });

  it("lets later ops address blocks that earlier ops of the patch created", () => {
    const state = stateOf();
    const result = valueOf(
      runAgentEdit(
        state,
        {
          kind: "patch",
          ops: [
            { type: "split_block", blockId: "lp2", offset: 4, newBlockId: "lp2b" },
            { type: "insert_inline", blockId: "lp2b", offset: 0, inlines: [{ text: "!" }] },
            { type: "insert_block", parentId: null, index: 0, block: { id: "q", type: "blockquote", children: [{ id: "qp", type: "paragraph", content: [] }] } },
            { type: "insert_inline", blockId: "qp", offset: 0, inlines: [{ text: "quote" }] },
          ],
          expectedBlocks: { lp2: hashOf(state, "lp2"), $root: topLevelHash(state.doc) },
        },
        agent,
      ),
    );
    expect(findBlock(result.state.doc, "lp2b")!.content).toEqual([{ text: "! and fast" }]);
    expect(findBlock(result.state.doc, "qp")!.content).toEqual([{ text: "quote" }]);
  });

  it("needs a hash for every addressed block and for the parent of every index", () => {
    const state = stateOf();
    const error = errorOf(
      runAgentEdit(
        state,
        {
          kind: "patch",
          ops: [
            { type: "merge_block", blockId: "p2", intoBlockId: "p1" },
            { type: "move_block", blockId: "h1", parentId: null, index: 1 },
          ],
          expectedBlocks: { p2: hashOf(state, "p2") },
        },
        agent,
      ),
    );
    expect(error.code).toBe("expected_blocks_missing");
    expect(error.details).toEqual({ blockIds: ["p1", "h1", "$root"] });
  });

  it("reports which op failed", () => {
    const state = stateOf();
    const error = errorOf(runAgentEdit(state, { kind: "patch", ops: [{ type: "set_block", blockId: "h1", attrs: { level: 2 } }, { type: "insert_inline", blockId: "h1", offset: 999, inlines: [{ text: "x" }] }], expectedBlocks: { h1: hashOf(state, "h1") } }, agent));
    expect(error.code).toBe("offset_out_of_range");
    expect(error.details).toMatchObject({ opIndex: 1 });
  });

  it("refuses unknown kinds and malformed expectedBlocks", () => {
    const state = stateOf();
    expect(errorOf(runAgentEdit(state, { kind: "rewrite", expectedBlocks: {} }, agent)).code).toBe("invalid_request");
    expect(errorOf(runAgentEdit(state, { kind: "patch", ops: [] }, agent)).code).toBe("invalid_request");
    expect(errorOf(runAgentEdit(state, { kind: "patch", ops: [], expectedBlocks: { p1: 1 } }, agent)).code).toBe("invalid_request");
    expect(errorOf(runAgentEdit(state, { kind: "patch", ops: [], expectedBlocks: {}, dryRun: "yes" }, agent)).code).toBe("invalid_request");
    expect(errorOf(runAgentEdit(state, { kind: "patch", ops: {}, expectedBlocks: {} }, agent)).code).toBe("invalid_request");
  });

  it("treats built-in object names in expectedBlocks as block ids", () => {
    const state = stateOf();
    const expectedBlocks = JSON.parse('{"__proto__": "x", "constructor": "y"}') as Record<string, string>;
    const error = errorOf(runAgentEdit(state, { kind: "patch", ops: [], expectedBlocks }, agent));
    expect(error.code).toBe("version_conflict");
    expect(error.details).toMatchObject({ blockId: "__proto__", actual: null });
    const missing = errorOf(runAgentEdit(state, { kind: "replace", blockId: "constructor", text: "x", expectedBlocks: {} }, agent));
    expect(missing).toMatchObject({ code: "expected_blocks_missing", details: { blockIds: ["constructor"] } });
  });
});

describe("patch: removing a container", () => {
  function listHashes(state: EditorState): Record<string, string> {
    return Object.fromEntries(["list", "li1", "lp1", "li2", "lp2"].map((id) => [id, hashOf(state, id)]));
  }

  it("needs the hash of every block inside the container", () => {
    const state = stateOf();
    const error = errorOf(runAgentEdit(state, { kind: "patch", ops: [{ type: "remove_block", blockId: "list" }], expectedBlocks: { list: hashOf(state, "list") } }, agent));
    expect(error.code).toBe("expected_blocks_missing");
    expect((error.details as { blockIds: string[] }).blockIds.sort()).toEqual(["li1", "li2", "lp1", "lp2"]);
  });

  it("fails with version_conflict when a block inside changed after the read", () => {
    const read = stateOf();
    const doc = sampleDoc();
    const typed = findBlock(doc, "lp1")!;
    (typed as { content?: unknown }).content = [{ text: "Fast, typed by the user" }];
    const changed = stateOf(doc);
    // The container's own hash does not see the edit, which is why the inside needs its own hashes.
    expect(hashOf(changed, "list")).toBe(hashOf(read, "list"));
    const error = errorOf(runAgentEdit(changed, { kind: "patch", ops: [{ type: "remove_block", blockId: "list" }], expectedBlocks: listHashes(read) }, agent));
    expect(error.code).toBe("version_conflict");
    expect(error.details).toMatchObject({ blockId: "lp1" });
  });

  it("removes the container when every hash is current", () => {
    const state = stateOf();
    const result = valueOf(runAgentEdit(state, { kind: "patch", ops: [{ type: "remove_block", blockId: "list" }], expectedBlocks: listHashes(state) }, agent));
    expect(findBlock(result.state.doc, "list")).toBeUndefined();
  });

  it("fails with too_large when the container holds more blocks than expectedBlocks may name", () => {
    const children: Block[] = [];
    for (let i = 0; i <= agentLimits.expectedBlocks; i++) children.push({ id: `c${i}`, type: "paragraph", content: [{ text: "x" }] });
    const state = stateOf({ blocks: [{ id: "big", type: "blockquote", children }] });
    const error = errorOf(runAgentEdit(state, { kind: "patch", ops: [{ type: "remove_block", blockId: "big" }], expectedBlocks: { big: hashOf(state, "big") } }, agent));
    expect(error.code).toBe("too_large");
  });
});

describe("patch: removing a container that took blocks in earlier in the same patch", () => {
  const insertQuote = { type: "insert_block", parentId: null, index: 0, block: { id: "q", type: "blockquote", children: [{ id: "qp", type: "paragraph", content: [] }] } };

  function quoteDoc(listIn: "bq" | "root"): Doc {
    const doc = sampleDoc();
    const list = doc.blocks.find((block) => block.id === "list")!;
    const rest = doc.blocks.filter((block) => block.id !== "list");
    const bq: Block = { id: "bq", type: "blockquote", children: [{ id: "bp", type: "paragraph", content: [{ text: "Quoted" }] }, ...(listIn === "bq" ? [list] : [])] };
    return { blocks: [...rest, bq, ...(listIn === "root" ? [list] : [])] };
  }

  function typedInLp1(doc: Doc): Doc {
    const copy = structuredClone(doc);
    (findBlock(copy, "lp1") as { content?: unknown }).content = [{ text: "Fast, typed by the user" }];
    return copy;
  }

  function insideHashes(state: EditorState): Record<string, string> {
    return Object.fromEntries(["list", "li1", "lp1", "li2", "lp2"].map((id) => [id, hashOf(state, id)]));
  }

  const moveList = { type: "move_block", blockId: "list", parentId: "q", index: 1 };
  const removeQuote = { type: "remove_block", blockId: "q" };

  it("needs the hash of every block inside a container moved into a new block that is then removed", () => {
    const state = stateOf();
    const expectedBlocks = { $root: topLevelHash(state.doc), list: hashOf(state, "list") };
    const error = errorOf(runAgentEdit(state, { kind: "patch", ops: [insertQuote, moveList, removeQuote], expectedBlocks }, agent));
    expect(error.code).toBe("expected_blocks_missing");
    expect((error.details as { blockIds: string[] }).blockIds.sort()).toEqual(["li1", "li2", "lp1", "lp2"]);
  });

  it("fails with version_conflict when a block inside the moved container changed", () => {
    const read = stateOf();
    const changed = stateOf(typedInLp1(sampleDoc()));
    const expectedBlocks = { $root: topLevelHash(read.doc), ...insideHashes(read) };
    expect(hashOf(changed, "list")).toBe(hashOf(read, "list"));
    const error = errorOf(runAgentEdit(changed, { kind: "patch", ops: [insertQuote, moveList, removeQuote], expectedBlocks }, agent));
    expect(error.code).toBe("version_conflict");
    expect(error.details).toMatchObject({ blockId: "lp1" });
  });

  it("removes the new block and what was moved into it when every hash is current", () => {
    const state = stateOf();
    const expectedBlocks = { $root: topLevelHash(state.doc), ...insideHashes(state) };
    const result = valueOf(runAgentEdit(state, { kind: "patch", ops: [insertQuote, moveList, removeQuote], expectedBlocks }, agent));
    expect(findBlock(result.state.doc, "list")).toBeUndefined();
    expect(findBlock(result.state.doc, "q")).toBeUndefined();
  });

  it("needs the hash of every block inside a container moved into an existing block that is then removed", () => {
    const read = stateOf(quoteDoc("root"));
    const ops = [{ type: "move_block", blockId: "list", parentId: "bq", index: 1 }, { type: "remove_block", blockId: "bq" }];
    const expectedBlocks = { list: hashOf(read, "list"), bq: hashOf(read, "bq"), bp: hashOf(read, "bp") };
    const error = errorOf(runAgentEdit(read, { kind: "patch", ops, expectedBlocks }, agent));
    expect(error.code).toBe("expected_blocks_missing");
    expect((error.details as { blockIds: string[] }).blockIds.sort()).toEqual(["li1", "li2", "lp1", "lp2"]);
    const full = { ...expectedBlocks, ...insideHashes(read) };
    const changed = stateOf(typedInLp1(quoteDoc("root")));
    expect(errorOf(runAgentEdit(changed, { kind: "patch", ops, expectedBlocks: full }, agent))).toMatchObject({ code: "version_conflict", details: { blockId: "lp1" } });
  });

  it("does not need the inside of a container that was moved out of a block before that block is removed", () => {
    const state = stateOf(quoteDoc("bq"));
    const ops = [{ type: "move_block", blockId: "list", parentId: null, index: 0 }, { type: "remove_block", blockId: "bq" }];
    const expectedBlocks = { $root: topLevelHash(state.doc), list: hashOf(state, "list"), bq: hashOf(state, "bq"), bp: hashOf(state, "bp") };
    const result = valueOf(runAgentEdit(state, { kind: "patch", ops, expectedBlocks }, agent));
    expect(findBlock(result.state.doc, "bq")).toBeUndefined();
    expect(findBlock(result.state.doc, "lp1")).toBeDefined();
  });

  it("needs every block inside a container that is removed without a move", () => {
    const state = stateOf(quoteDoc("bq"));
    const error = errorOf(runAgentEdit(state, { kind: "patch", ops: [{ type: "remove_block", blockId: "bq" }], expectedBlocks: { bq: hashOf(state, "bq") } }, agent));
    expect((error.details as { blockIds: string[] }).blockIds.sort()).toEqual(["bp", "li1", "li2", "list", "lp1", "lp2"]);
  });

  it("fails with too_large, naming the removed blocks, when the block and what is inside it need more hashes than expectedBlocks may hold", () => {
    const children: Block[] = [];
    for (let i = 0; i < agentLimits.expectedBlocks; i++) children.push({ id: `c${i}`, type: "paragraph", content: [{ text: "x" }] });
    const state = stateOf({ blocks: [{ id: "big", type: "blockquote", children }] });
    const error = errorOf(runAgentEdit(state, { kind: "patch", ops: [{ type: "remove_block", blockId: "big" }], expectedBlocks: { big: hashOf(state, "big") } }, agent));
    expect(error.code).toBe("too_large");
    expect(error.message).toContain("this patch removes");
  });
});

describe("patch: an op that cannot apply fails the plan", () => {
  it("fails with duplicate_block_id and opIndex 0 when an inserted id already exists, so a held plan cannot remove unpinned blocks", () => {
    const doc = sampleDoc();
    const list = doc.blocks.find((block) => block.id === "list")!;
    const bq: Block = { id: "bq", type: "blockquote", children: [{ id: "q", type: "paragraph", content: [{ text: "Nested" }] }] };
    const state = stateOf({ blocks: [...doc.blocks.filter((block) => block.id !== "list"), bq, list] });
    const ops = [
      { type: "insert_block", parentId: null, index: 0, block: { id: "q", type: "blockquote", children: [{ id: "qp", type: "paragraph", content: [] }] } },
      { type: "move_block", blockId: "list", parentId: "q", index: 1 },
      { type: "remove_block", blockId: "q" },
    ];
    const expectedBlocks = { $root: topLevelHash(state.doc), list: hashOf(state, "list") };
    const error = errorOf(planAgentEdit(state, { kind: "patch", ops, expectedBlocks }, agent));
    expect(error.code).toBe("duplicate_block_id");
    expect(error.details).toMatchObject({ opIndex: 0 });
  });

  it("fails with too_deep and the op's index when a move would nest past the limit", () => {
    let chain: Block = { id: "deep", type: "blockquote", children: [{ id: "deepp", type: "paragraph", content: [] }] };
    for (let i = 97; i >= 0; i--) chain = { id: `bq${i}`, type: "blockquote", children: [chain] };
    const wrap: Block = { id: "wrap", type: "blockquote", children: [{ id: "wp", type: "paragraph", content: [] }] };
    const state = stateOf({ blocks: [wrap, chain] });
    const ops = [{ type: "move_block", blockId: "wrap", parentId: "deep", index: 0 }];
    const expectedBlocks = { wrap: hashOf(state, "wrap"), deep: hashOf(state, "deep") };
    const error = errorOf(planAgentEdit(state, { kind: "patch", ops, expectedBlocks }, agent));
    expect(error.code).toBe("too_deep");
    expect(error.details).toMatchObject({ opIndex: 0 });
  });

  it("fails with invalid_request and the op's index when an op is not a plain object", () => {
    const state = stateOf();
    const error = errorOf(planAgentEdit(state, { kind: "patch", ops: [{ type: "remove_block", blockId: "p1" }, "nope"], expectedBlocks: { p1: hashOf(state, "p1") } }, agent));
    expect(error.code).toBe("invalid_request");
    expect(error.details).toMatchObject({ opIndex: 1 });
  });
});

describe("patch: ops without a parentId", () => {
  it("need the top-level hash, as a null parentId does", () => {
    const state = stateOf();
    const insert = { type: "insert_block", index: 0, block: { id: "n", type: "paragraph", content: [] } };
    const insertError = errorOf(runAgentEdit(state, { kind: "patch", ops: [insert], expectedBlocks: {} }, agent));
    expect(insertError).toMatchObject({ code: "expected_blocks_missing", details: { blockIds: ["$root"] } });
    const move = { type: "move_block", blockId: "h1", index: 1 };
    const moveError = errorOf(runAgentEdit(state, { kind: "patch", ops: [move], expectedBlocks: { h1: hashOf(state, "h1") } }, agent));
    expect(moveError).toMatchObject({ code: "expected_blocks_missing", details: { blockIds: ["$root"] } });
    const result = valueOf(runAgentEdit(state, { kind: "patch", ops: [insert], expectedBlocks: { $root: topLevelHash(state.doc) } }, agent));
    expect(result.state.doc.blocks[0]!.id).toBe("n");
  });
});

describe("error messages", () => {
  it("quote only a few ids, each cut short, however many the request names", () => {
    const state = stateOf();
    const long = "k".repeat(5000);
    const ops = [];
    for (let i = 0; i < 500; i++) ops.push({ type: "set_block", blockId: `${long}${i}`, attrs: {} }, { type: "set_block", blockId: `${i}${long}`, attrs: {} });
    const error = errorOf(runAgentEdit(state, { kind: "patch", ops, expectedBlocks: {} }, agent));
    expect(error.code).toBe("expected_blocks_missing");
    expect(error.message.length).toBeLessThan(1000);
    expect(error.message).toContain("and 995 more");
    expect(errorOf(runAgentEdit(state, { kind: "replace", blockId: long, text: "x", expectedBlocks: { [long]: "h" } }, agent)).message.length).toBeLessThan(1000);
    expect(errorOf(readDoc(state.doc, { after: long })).message.length).toBeLessThan(1000);
    expect(errorOf(runAgentEdit(state, { kind: "patch", ops: [], expectedBlocks: { [long]: 1 as unknown as string } }, agent)).message.length).toBeLessThan(1000);
  });
});

describe("search snippets", () => {
  it("do not start or end inside a surrogate pair", () => {
    const text = `${"😀".repeat(30)}aneedleb${"😀".repeat(30)}`;
    const state = stateOf({ blocks: [{ id: "e", type: "paragraph", content: [{ text }] }] });
    const hit = valueOf(searchDoc(state.doc, { query: "needle" })).hits[0]!;
    expect(hit.snippet).toMatch(/^(?:[\uD800-\uDBFF][\uDC00-\uDFFF])+aneedleb(?:[\uD800-\uDBFF][\uDC00-\uDFFF])+$/);
  });
});

describe("dry run", () => {
  it("previews an edit without changing the state or its history", () => {
    const state = stateOf();
    const docBefore = state.doc;
    const historyBefore = state.history;
    const edit = { kind: "replace", blockId: "lp1", text: "Quick", expectedBlocks: { lp1: hashOf(state, "lp1") } } as const;
    const preview = valueOf(runAgentEdit(state, { ...edit, dryRun: true }, agent));
    expect(preview.dryRun).toBe(true);
    expect(state.doc).toBe(docBefore);
    expect(state.history).toBe(historyBefore);
    expect(preview.state.history).toBe(historyBefore);
    expect(findBlock(state.doc, "lp1")!.content).toEqual([{ text: "Fast" }]);
    const real = valueOf(runAgentEdit(state, edit, agent));
    expect(preview.state.doc).toEqual(real.state.doc);
    expect(preview.blocks).toEqual(real.blocks);
    expect(preview.transaction.ops).toEqual(real.transaction.ops);
  });

  it("fails a dry run the same way as the real edit", () => {
    const state = stateOf();
    const error = errorOf(runAgentEdit(state, { kind: "replace", blockId: "p1", text: "x", expectedBlocks: { p1: "stale" }, dryRun: true }, agent));
    expect(error.code).toBe("version_conflict");
  });
});

describe("hostile agent requests", () => {
  const budget = timeBudgetMs();

  it("searches a 300 KB block for a query that almost matches everywhere, in linear time", () => {
    const doc: Doc = { blocks: [{ id: "p", type: "paragraph", content: [{ text: "a".repeat(300_000) }] }] };
    const query = "a".repeat(agentLimits.searchQuery - 1) + "b";
    for (const caseSensitive of [true, false]) {
      const { value, ms } = timed(() => searchDoc(doc, { query, caseSensitive }));
      expect(valueOf(value).hits).toEqual([]);
      expect(ms).toBeLessThan(budget);
    }
  });

  it("stops at the hit limit on text that matches at every unit", () => {
    const doc: Doc = { blocks: Array.from({ length: 300 }, (_, i): Block => ({ id: `p${i}`, type: "paragraph", content: [{ text: "a".repeat(1000) }] })) };
    const { value, ms } = timed(() => searchDoc(doc, { query: "a", limit: agentLimits.searchHits }));
    expect(valueOf(value)).toMatchObject({ truncated: true });
    expect(valueOf(value).hits).toHaveLength(agentLimits.searchHits);
    expect(ms).toBeLessThan(budget);
  });

  it("refuses requests nested 100,000 levels deep with too_deep", () => {
    const state = stateOf();
    let deep: Record<string, unknown> = { type: "paragraph", content: [] };
    for (let i = 0; i < 100_000; i++) deep = { type: "blockquote", children: [deep] };
    const insert = timed(() => runAgentEdit(state, { kind: "insert", at: { after: "p1" }, blocks: [deep], expectedBlocks: { p1: hashOf(state, "p1") } }, agent));
    expect(errorOf(insert.value).code).toBe("too_deep");
    expect(insert.ms).toBeLessThan(budget);
    const read = timed(() => readDoc(state.doc, { blockIds: [deep] } as never));
    expect(errorOf(read.value).code).toBe("too_deep");
    expect(read.ms).toBeLessThan(budget);
  });

  it("refuses lists with holes with invalid_request", () => {
    const state = stateOf();
    // eslint-disable-next-line no-sparse-arrays
    const ops = [, { type: "set_block", blockId: "h1", attrs: { level: 2 } }];
    expect(errorOf(runAgentEdit(state, { kind: "patch", ops, expectedBlocks: { h1: hashOf(state, "h1") } }, agent)).code).toBe("invalid_request");
    const sparse: string[] = [];
    sparse[3] = "p1";
    expect(errorOf(readDoc(state.doc, { blockIds: sparse })).code).toBe("invalid_request");
  });

  it("refuses oversized inserts, patches and expectedBlocks with too_large before any work", () => {
    const state = stateOf();
    const p1 = { p1: hashOf(state, "p1") };
    const wide = { type: "blockquote", children: Array.from({ length: agentLimits.insertBlocks }, () => ({ type: "paragraph", content: [] })) };
    const insert = timed(() => runAgentEdit(state, { kind: "insert", at: { after: "p1" }, blocks: [wide], expectedBlocks: p1 }, agent));
    expect(errorOf(insert.value).code).toBe("too_large");
    expect(insert.ms).toBeLessThan(budget);
    const ops = Array.from({ length: agentLimits.patchOps + 1 }, () => ({ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "x" }] }));
    expect(errorOf(runAgentEdit(state, { kind: "patch", ops, expectedBlocks: p1 }, agent)).code).toBe("too_large");
    const expectedBlocks = Object.fromEntries(Array.from({ length: agentLimits.expectedBlocks + 1 }, (_, i) => [`b${i}`, "h"]));
    expect(errorOf(runAgentEdit(state, { kind: "patch", ops: [], expectedBlocks }, agent)).code).toBe("too_large");
  });

  it("applies the largest allowed patch on a 2,000-block document within the time budget", () => {
    const doc: Doc = { blocks: Array.from({ length: 2000 }, (_, i): Block => ({ id: `p${i}`, type: "paragraph", content: [{ text: `line ${i}` }] })) };
    const state = stateOf(doc);
    const read = valueOf(readDoc(state.doc, { limit: agentLimits.readBlocks }));
    const expectedBlocks = Object.fromEntries(read.blocks.map((block) => [block.id, block.hash]));
    const ops = Array.from({ length: agentLimits.patchOps }, (_, i) => ({ type: "insert_inline", blockId: `p${i % agentLimits.readBlocks}`, offset: 0, inlines: [{ text: "x" }] }));
    const { value, ms } = timed(() => runAgentEdit(state, { kind: "patch", ops, expectedBlocks }, agent));
    expect(valueOf(value).blocks).toHaveLength(agentLimits.readBlocks);
    expect(ms).toBeLessThan(budget);
  });
});
