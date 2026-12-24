// Text joined into a block that someone else removes, joins elsewhere or never kept (#848).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Block } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindYDoc, readDoc } from "../src/index.ts";
import { paragraph, Session, shown, textOf, type Person } from "./support/session.ts";

const four = [paragraph("a", "one"), paragraph("b", "two"), paragraph("c", "three"), paragraph("d", "four")];

describe("text joined into a block that is gone", () => {
  it("shows again in its own block when someone else removed the one it was joined into", () => {
    const session = new Session(2, four);
    session.join(0, "c");
    session.remove(1, "b");
    session.sync();
    expect(shown(session.blocks(0))).toEqual(["a:one", "c:three", "d:four"]);
    // Both of them can still undo what they did, and nothing is lost or doubled.
    session.people[1]!.editor.run("undo");
    session.sync();
    expect(shown(session.blocks(0))).toEqual(["a:one", "b:two", "c:three", "d:four"]);
  });

  it("shows again when the one it was joined into was joined elsewhere at the same time", () => {
    const session = new Session(2, four);
    // Moved apart, so the join copies the text.
    session.edit(0, { type: "move_block", blockId: "b", parentId: null, index: 3, from: { parentId: null, index: 1 } });
    session.join(0, "b");
    session.join(1, "c");
    session.sync();
    const text = shown(session.blocks(0)).join(" ");
    for (const word of ["one", "two", "three", "four"]) expect(text).toContain(word);
  });

  it.each([
    ["the join", "before syncing", true, false],
    ["the join", "after syncing", true, true],
    ["nothing else", "before syncing", false, false],
    ["nothing else", "after syncing", false, true],
  ])("is still there when a block added in between was undone, and so was %s, %s", (_, __, undoesJoin, syncsFirst) => {
    const session = new Session(2, four);
    session.insertAfter(1, "b", paragraph("new", "new"));
    session.join(0, "c");
    if (syncsFirst) session.sync();
    session.people[1]!.editor.run("undo");
    if (undoesJoin) session.people[0]!.editor.run("undo");
    session.sync();
    const text = shown(session.blocks(0)).join(" ");
    expect(text).toContain("two");
    expect(text).toContain("three");
  });

  it("is an ordinary block again once someone edits it, also when two people do at once", () => {
    const session = new Session(2, four);
    session.join(0, "c");
    session.remove(1, "b");
    session.sync();
    session.edit(0, { type: "insert_inline", blockId: "c", offset: 0, inlines: [{ text: "<" }] });
    session.edit(1, { type: "insert_inline", blockId: "c", offset: 5, inlines: [{ text: ">" }] });
    session.sync();
    expect(shown(session.blocks(0))).toEqual(["a:one", "c:<three>", "d:four"]);
    session.remove(1, "c");
    session.sync();
    expect(shown(session.blocks(1))).toEqual(["a:one", "d:four"]);
  });

  it("stays with the block it was joined into while that is there", () => {
    const session = new Session(2, four);
    session.join(0, "c");
    session.edit(1, { type: "insert_inline", blockId: "c", offset: 5, inlines: [{ text: "!" }] });
    session.sync();
    expect(shown(session.blocks(1))).toEqual(["a:one", "b:twothree!", "d:four"]);
  });

  it("goes for good when that block is removed with the text in it", () => {
    const session = new Session(2, four);
    session.join(0, "c");
    session.sync();
    session.remove(1, "b");
    session.sync();
    expect(shown(session.blocks(0))).toEqual(["a:one", "d:four"]);
    expect([...session.people[0]!.ydoc.getMap("blocks").keys()].sort()).toEqual(["a", "d"]);
  });

  it.each(["", "three"])("keeps what someone types in it at the same time, whatever it held (%j) and was deleted since", (text) => {
    const session = new Session(2, [paragraph("a", "one"), paragraph("b", "two"), paragraph("c", text)]);
    session.join(0, "c");
    session.edit(0, { type: "remove_inline", blockId: "b", offset: 1, length: 2 + text.length });
    session.edit(1, { type: "insert_inline", blockId: "c", offset: 0, inlines: [{ text: "typed" }] });
    session.remove(1, "b");
    session.sync();
    expect(shown(session.blocks(0))).toEqual(["a:one", "c:typed"]);
  });
});

it("a line that shows text from a join keeps it when someone else joins the start of that text, and that line is removed (#1223)", () => {
  const session = new Session(2, four);
  session.join(0, "c");
  session.remove(1, "b");
  session.deliver(1);
  expect(shown(session.blocks(1))).toEqual(["a:one", "c:three", "d:four"]);
  // Its text is still under the boundary of b, which the other person takes away.
  session.edit(1, { type: "move_block", blockId: "c", parentId: null, index: 2, from: { parentId: null, index: 1 } });
  session.join(0, "b");
  session.remove(1, "a");
  session.sync();
  expect(shown(session.blocks(0))).toEqual(["d:four", "c:three"]);
});

// Known gaps while someone types in the block being joined (#1067).
it("a block that shows again keeps its place when someone presses Enter at its start", () => {
  const session = new Session(2, four);
  session.remove(0, "b");
  session.people[0]!.editor.run("undo");
  session.join(1, "c");
  session.sync();
  expect(shown(session.blocks(0))).toEqual(["a:one", "b:two", "c:three", "d:four"]);
  session.edit(0, { type: "split_block", blockId: "c", offset: 0, newBlockId: "n" });
  session.sync();
  expect(shown(session.blocks(0))).toEqual(["a:one", "b:two", "c:", "n:three", "d:four"]);
});

it("stays when it ended up in a block someone added in between, and the one it was joined into is removed", () => {
  const session = new Session(2, four);
  session.join(0, "c");
  session.insertAfter(1, "b", paragraph("n", "new"));
  session.deliver(0);
  expect(shown(session.blocks(0))).toEqual(["a:one", "b:two", "n:newthree", "d:four"]);
  session.remove(0, "b");
  session.people[1]!.editor.run("undo");
  session.sync();
  expect(shown(session.blocks(0))).toEqual(["a:one", "c:three", "d:four"]);
});

it("three people joining and undoing around one block see what is stored", () => {
  const quote: Block = { id: "q", type: "blockquote", children: [paragraph("q1", "quote"), paragraph("q2", "last")] };
  const session = new Session(3, [paragraph("a", "one"), quote, paragraph("b", "two"), paragraph("c", "three"), paragraph("d", "four")]);
  const merge = (person: number, blockId: string, intoBlockId: string) => expect(session.edit(person, { type: "merge_block", blockId, intoBlockId })).toBe(true);
  const run = (person: number, command: "undo" | "redo") => session.people[person]!.editor.run(command);
  const receive = (to: number, from: number) => {
    const { ydoc, inbox } = session.people[to]!;
    Y.applyUpdate(ydoc, inbox.get(from)!.shift()!, "peer");
  };
  merge(1, "d", "b");
  session.insertAfter(0, "a", paragraph("n3", "new"));
  merge(0, "b", "n3");
  merge(2, "b", "q2");
  receive(0, 2);
  run(0, "undo");
  run(2, "undo");
  run(0, "undo");
  receive(0, 2);
  run(0, "redo");
  run(0, "redo");
  session.sync();
});

describe("typing in a block while someone else joins it", () => {
  const typeIn = (session: Session, person: number, blockId: string) => session.edit(person, { type: "insert_inline", blockId, offset: 0, inlines: [{ text: "typed" }] });

  it.fails("keeps both the typed text and the rest when the join copied it into a block that was removed", () => {
    const session = new Session(2, [paragraph("a", "one"), paragraph("c", "three"), paragraph("b", "two")]);
    session.edit(0, { type: "move_block", blockId: "c", parentId: null, index: 2, from: { parentId: null, index: 1 } });
    session.sync();
    session.join(0, "c");
    session.remove(1, "b");
    typeIn(session, 1, "c");
    session.sync();
    expect(shown(session.blocks(0))).toEqual(["a:one", "c:typedthree"]);
  });

  it("keeps text typed at its start when the join is undone and the block before it removed", () => {
    const session = new Session(2, four);
    typeIn(session, 0, "c");
    session.join(1, "c");
    session.people[1]!.editor.run("undo");
    session.remove(1, "b");
    session.sync();
    expect(shown(session.blocks(0))).toEqual(["a:one", "c:typedthree", "d:four"]);
  });
});

// ---- Any history ---------------------------------------------------------------------------------

interface Step {
  readonly person: number;
  readonly kind: "join" | "split" | "move" | "remove" | "insert" | "undo" | "redo" | "deliver" | "sync";
  readonly at: number;
  readonly to: number;
}

const wordsIn = (blocks: readonly Block[]): string[] => blocks.flatMap((block) => textOf(block).match(/\w+;/g) ?? []);

const lostWords = (people: number, steps: readonly Step[], order: readonly number[]): string[] => play(people, steps, order).lost;

/** Plays a history of unique words. A word counts as deleted when a person's own step makes it go from what they see. */
function play(people: number, steps: readonly Step[], order: readonly number[]): { readonly lost: string[]; readonly ydoc: Y.Doc } {
  const start = ["a", "b", "c", "d"].map((id) => paragraph(id, `${id}1;${id}2;`));
  const session = new Session(people, start);
  const written = new Set(wordsIn(start));
  const deleted = new Set<string>();
  let turn = 0;
  const pick = () => order[turn++ % order.length]!;
  let made = 0;
  for (const { person: who, kind, at, to } of steps) {
    const person = who % people;
    const blocks = session.blocks(person);
    const block = blocks[at % blocks.length]!;
    const before = wordsIn(blocks);
    if (kind === "sync") session.sync(pick);
    if (kind === "deliver") session.deliver(person, at);
    if (kind === "sync" || kind === "deliver") continue;
    if (kind === "undo" || kind === "redo") session.people[person]!.editor.run(kind);
    if (kind === "join" && at % blocks.length > 0) session.join(person, block.id);
    if (kind === "remove" && blocks.length > 1) session.remove(person, block.id);
    if (kind === "move" && blocks.length > 1) session.edit(person, { type: "move_block", blockId: block.id, parentId: null, index: to % blocks.length, from: { parentId: null, index: at % blocks.length } });
    if (kind === "split") {
      const text = textOf(block);
      const cuts = [0, ...[...text.matchAll(/;/g)].map((match) => match.index + 1)];
      session.edit(person, { type: "split_block", blockId: block.id, offset: cuts[to % cuts.length]!, newBlockId: `n${made++}` });
    }
    if (kind === "insert") {
      const word = `n${made}w;`;
      if (session.insertAfter(person, block.id, paragraph(`n${made++}`, word))) written.add(word);
    }
    const after = new Set(wordsIn(session.blocks(person)));
    for (const word of before) if (!after.has(word)) deleted.add(word);
  }
  session.sync(pick);
  const left = new Set(wordsIn(session.blocks(0)));
  return { lost: [...written].filter((word) => !left.has(word) && !deleted.has(word)), ydoc: session.people[0]!.ydoc };
}

/** Says whether words were lost in the way #1067 knows: they are in a copy that a join made of a line that is gone since. */
function whyLost(lost: readonly string[], ydoc: Y.Doc): string {
  const inCopyOfGoneLine = new Set<string>();
  for (const text of ydoc.getMap<Y.Text>("texts").values()) {
    let name: string | undefined;
    for (const { insert } of text.toDelta() as { insert: string | { end?: true; block?: string } }[]) {
      if (typeof insert !== "string") {
        // A boundary starts another line's text; an end marker without a name changes nothing.
        if (insert.end !== true) name = undefined;
        else name = insert.block ?? name;
      } else if (name !== undefined && !ydoc.getMap("blocks").has(name)) for (const word of insert.match(/\w+;/g) ?? []) inCopyOfGoneLine.add(word);
    }
  }
  return lost.every((word) => inCopyOfGoneLine.has(word))
    ? "known, see #1067: a join copied a line that was apart, while someone else split that line and removed its first part. Probably not from your change, unless it touches joins"
    : "not the loss that #1067 describes";
}

const steps = (kinds: readonly Step["kind"][]) =>
  fc.array(fc.record({ person: fc.nat(2), kind: fc.constantFrom(...kinds), at: fc.nat(20), to: fc.nat(20) }), { minLength: 2, maxLength: 12 });
const edits = ["join", "join", "join", "split", "move", "remove", "insert", "deliver", "deliver", "sync"] as const;

describe("no history of joins, splits, moves, removals and new blocks loses text nobody deleted", () => {
  // Found by the property below, each from one of 1,000 histories or more.
  it.each<[string, number, Step[]]>([
    ["a join copies text that holds another join", 2, [
      { person: 0, kind: "move", at: 0, to: 5 },
      { person: 0, kind: "join", at: 6, to: 0 },
      { person: 1, kind: "join", at: 3, to: 0 },
      { person: 1, kind: "join", at: 17, to: 0 },
      { person: 0, kind: "remove", at: 4, to: 0 },
    ]],
    ["a joined block is moved before the removal reaches someone", 3, [
      { person: 0, kind: "remove", at: 13, to: 0 },
      { person: 2, kind: "join", at: 14, to: 0 },
      { person: 2, kind: "deliver", at: 0, to: 0 },
      { person: 2, kind: "move", at: 4, to: 0 },
    ]],
    ["two people undo joins of one block", 2, [
      { person: 0, kind: "move", at: 6, to: 13 },
      { person: 1, kind: "join", at: 5, to: 0 },
      { person: 0, kind: "join", at: 10, to: 0 },
      { person: 0, kind: "undo", at: 0, to: 0 },
      { person: 1, kind: "undo", at: 0, to: 0 },
    ]],
    ["a block comes back in front of another joined one while its text went elsewhere", 2, [
      { person: 0, kind: "remove", at: 0, to: 0 },
      { person: 1, kind: "move", at: 0, to: 5 },
      { person: 0, kind: "join", at: 20, to: 0 },
      { person: 0, kind: "join", at: 3, to: 0 },
      { person: 0, kind: "undo", at: 0, to: 0 },
      { person: 1, kind: "join", at: 10, to: 0 },
    ]],
    ["a joined block's old place holds what is left of another", 3, [
      { person: 0, kind: "insert", at: 0, to: 0 },
      { person: 0, kind: "move", at: 0, to: 7 },
      { person: 1, kind: "join", at: 2, to: 0 },
      { person: 0, kind: "sync", at: 0, to: 0 },
      { person: 0, kind: "join", at: 10, to: 0 },
      { person: 2, kind: "split", at: 0, to: 0 },
      { person: 1, kind: "remove", at: 5, to: 0 },
      { person: 2, kind: "remove", at: 9, to: 0 },
      { person: 1, kind: "join", at: 20, to: 0 },
    ]],
    ["the line a joined block's text went to is split and removed (#1223)", 2, [
      { person: 0, kind: "join", at: 2, to: 0 },
      { person: 1, kind: "join", at: 7, to: 0 },
      { person: 1, kind: "split", at: 2, to: 6 },
      { person: 1, kind: "remove", at: 13, to: 0 },
      { person: 1, kind: "deliver", at: 0, to: 0 },
      { person: 1, kind: "move", at: 4, to: 1 },
      { person: 1, kind: "split", at: 0, to: 0 },
      { person: 0, kind: "join", at: 1, to: 0 },
      { person: 0, kind: "join", at: 0, to: 0 },
      { person: 1, kind: "remove", at: 13, to: 0 },
    ]],
    ["a line is joined into two others, and the first is left with only its name (#1067)", 3, [
      { person: 2, kind: "remove", at: 3, to: 0 },
      { person: 2, kind: "join", at: 1, to: 0 },
      { person: 1, kind: "remove", at: 0, to: 0 },
      { person: 1, kind: "move", at: 0, to: 2 },
      { person: 1, kind: "join", at: 2, to: 0 },
      { person: 0, kind: "join", at: 2, to: 0 },
    ]],
  ])("loses nothing when %s", (_, people, history) => {
    expect(lostWords(people, history, [0])).toEqual([]);
  });

  // Known gap (#1067): a join copies a line's text, and someone else splits that line and removes its first part. The
  // copy then names a line that is gone, and the split-off part is left empty.
  it.fails.each<[string, number, Step[]]>([
    ["the one with the copy is removed too", 2, [
      { person: 1, kind: "move", at: 1, to: 0 },
      { person: 1, kind: "join", at: 1, to: 0 },
      { person: 0, kind: "split", at: 0, to: 0 },
      { person: 0, kind: "remove", at: 0, to: 0 },
      { person: 0, kind: "remove", at: 1, to: 0 },
    ]],
    ["the split-off part shows joined text (seed 1595928080)", 2, [
      { person: 1, kind: "join", at: 1, to: 0 },
      { person: 1, kind: "join", at: 1, to: 0 },
      { person: 0, kind: "move", at: 0, to: 1 },
      { person: 0, kind: "move", at: 11, to: 1 },
      { person: 0, kind: "join", at: 10, to: 0 },
      { person: 1, kind: "remove", at: 7, to: 0 },
      { person: 1, kind: "split", at: 0, to: 0 },
      { person: 1, kind: "remove", at: 0, to: 0 },
    ]],
  ])("keeps the split-off part of a line that was joined elsewhere, when %s", (_, people, history) => {
    expect(lostWords(people, history, [0])).toEqual([]);
  });

  it.each([
    ["two people", 2, edits],
    ["three people", 3, edits],
    ["two people who also undo", 2, [...edits, "undo", "undo", "redo"] as const],
    ["three people who also undo", 3, [...edits, "undo", "undo", "redo"] as const],
  ] as const)("%s", (_, people, kinds) => {
    fc.assert(
      fc.property(steps(kinds), fc.array(fc.nat(50), { minLength: 1, maxLength: 30 }), (history, order) => {
        const { lost, ydoc } = play(people, history, order);
        expect(lost, lost.length > 0 ? whyLost(lost, ydoc) : undefined).toEqual([]);
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);

  it("says when a loss is the known one (#1067)", () => {
    const { lost, ydoc } = play(2, [
      { person: 1, kind: "move", at: 1, to: 0 },
      { person: 1, kind: "join", at: 1, to: 0 },
      { person: 0, kind: "split", at: 0, to: 0 },
      { person: 0, kind: "remove", at: 0, to: 0 },
      { person: 0, kind: "remove", at: 1, to: 0 },
    ], [0]);
    // Once #1067 is fixed nothing is lost here, and this test and `whyLost` can go.
    expect(lost).toEqual(["a1;", "a2;"]);
    expect(whyLost(lost, ydoc)).toContain("known, see #1067");
    // Words that are in no copy of a line that is gone.
    expect(whyLost(["b1;", "c1;"], ydoc)).toBe("not the loss that #1067 describes");
  });
});

// ---- Older and malformed documents ----------------------------------------------------------------

describe("what is stored", () => {
  it("opens a document from before this unchanged, with the text at boundaries no entry names hidden", () => {
    const ydoc = new Y.Doc();
    const entry = (boundary: string, order: string) => new Y.Map<unknown>(Object.entries({ type: "paragraph", attrs: {}, kind: "text", parent: null, order, text: "t", boundary }));
    const text = new Y.Text();
    ydoc.getMap("texts").set("t", text);
    // "c" was joined into "b", which was then removed; "b" was put back empty, elsewhere.
    text.applyDelta([{ insert: { block: "a", boundary: "1" } }, { insert: "one" }, { insert: { end: true } }, { insert: { block: "b", boundary: "2" } }, { insert: { end: true } }, { insert: "three" }, { insert: { end: true } }, { insert: { block: "b", boundary: "3" } }, { insert: { end: true } }]);
    ydoc.getMap("blocks").set("a", entry("1", "a0"));
    ydoc.getMap("blocks").set("b", entry("3", "a1"));
    const before = Y.encodeStateAsUpdate(ydoc);
    bindYDoc(ydoc, { onRemoteTransaction: () => expect.unreachable() });
    expect(shown(readDoc(ydoc).blocks)).toEqual(["a:one", "b:"]);
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
  });

  it.each([[1], ["true"], [null], [{}], [[true]]])("reads a `joined` of %j as not joined", (joined) => {
    const session = new Session(1, four);
    const [{ ydoc, editor }] = session.people as [Person];
    ydoc.transact(() => (ydoc.getMap("blocks").get("c") as Y.Map<unknown>).set("joined", joined), "peer");
    expect(shown(readDoc(ydoc).blocks)).toEqual(shown(four));
    expect(shown(editor.doc.blocks)).toEqual(shown(four));
  });

  it("ignores end markers that name no block, one that isn't there, or one with text of its own", () => {
    const session = new Session(1, four);
    const [{ ydoc, editor }] = session.people as [Person];
    const text = [...ydoc.getMap("texts").values()][0] as Y.Text;
    for (const block of [7, null, {}, "gone", "__proto__", "constructor", "", "$x", "d"]) {
      ydoc.transact(() => text.insertEmbed(1, { end: true, block }), "peer");
      expect(shown(editor.doc.blocks)).toEqual(shown(four));
      expect(shown(readDoc(ydoc).blocks)).toEqual(shown(four));
    }
  });

  it("hides a joined block whose text is gone, and shows it when a peer takes the mark away", () => {
    const session = new Session(1, four);
    const [{ ydoc, editor }] = session.people as [Person];
    const entry = ydoc.getMap("blocks").get("c") as Y.Map<unknown>;
    ydoc.transact(() => {
      const text = [...ydoc.getMap("texts").values()][0] as Y.Text;
      text.delete("[one]".length + "[two]".length + 1, "three".length);
      entry.set("joined", true);
    }, "peer");
    expect(shown(editor.doc.blocks)).toEqual(shown(readDoc(ydoc).blocks));
    expect(editor.doc.blocks.some(({ id }) => id === "c")).toBe(false);
    ydoc.transact(() => entry.delete("joined"), "peer");
    expect(shown(editor.doc.blocks)).toEqual(["a:one", "b:two", "c:", "d:four"]);
  });
});

describe("text typed at the start of a block while someone joins that block", () => {
  // The client id decides where Yjs puts two inserts at one spot, so each case runs with either person typing.
  describe.each([[0, 1], [1, 0]])("typed by person %i", (typist, joiner) => {
    const typed = (session: Session, text = "typed", offset = 0) => session.edit(typist, { type: "insert_inline", blockId: "c", offset, inlines: [{ text }] });

    it.each([
      ["undoes that", (session: Session) => session.people[joiner]!.editor.run("undo"), ["a:one", "b:two", "c:typedthree", "d:four"]],
      ["presses Enter there", (session: Session) => session.edit(joiner, { type: "split_block", blockId: "b", offset: 3, newBlockId: "n" }), ["a:one", "b:two", "n:typedthree", "d:four"]],
      [
        "undoes that and removes the block before",
        (session: Session) => {
          session.people[joiner]!.editor.run("undo");
          session.remove(joiner, "b");
        },
        ["a:one", "c:typedthree", "d:four"],
      ],
      [
        "undoes that, joins again and undoes again",
        (session: Session) => {
          session.people[joiner]!.editor.run("undo");
          session.join(joiner, "c");
          session.people[joiner]!.editor.run("undo");
        },
        ["a:one", "b:two", "c:typedthree", "d:four"],
      ],
    ])("stays at its start when the other person %s", (_, then, expected) => {
      const session = new Session(2, four);
      typed(session);
      session.join(joiner, "c");
      then(session);
      session.sync();
      expect(shown(session.blocks(0))).toEqual(expected);
    });

    it("stays in one block when the undo arrives between two letters", () => {
      const session = new Session(2, four);
      typed(session, "x");
      session.join(joiner, "c");
      session.people[joiner]!.editor.run("undo");
      while ([...session.people[typist]!.inbox.values()].some((updates) => updates.length > 0)) session.deliver(typist);
      typed(session, "y", 1);
      session.sync();
      expect(shown(session.blocks(0))).toEqual(["a:one", "b:two", "c:xythree", "d:four"]);
    });

    it("stays in front of it when it was joined, undone, and joined again in turn", () => {
      const session = new Session(2, four);
      session.join(joiner, "c");
      session.people[joiner]!.editor.run("undo");
      session.sync();
      typed(session);
      session.join(joiner, "c");
      session.people[joiner]!.editor.run("undo");
      session.sync();
      expect(shown(session.blocks(0))).toEqual(["a:one", "b:two", "c:typedthree", "d:four"]);
    });
  });
});

it.each([[0, 1], [1, 0]])("two people joining around the same empty paragraph keep both new texts (#1092), first person %i", (one, other) => {
  const session = new Session(2, [paragraph("a", "one"), paragraph("e", ""), paragraph("d", "four")]);
  session.insertAfter(one, "e", paragraph("newA", "newA"));
  session.join(one, "newA");
  session.insertAfter(one, "a", paragraph("topA", "topA"));
  session.join(one, "e");
  session.insertAfter(other, "a", paragraph("newB", "newB"));
  session.edit(other, { type: "merge_block", blockId: "newB", intoBlockId: "e" });
  session.sync();
  const text = session.blocks(0).map(textOf).join(" ");
  for (const word of ["one", "topA", "newA", "newB", "four"]) expect(text.split(word)).toHaveLength(2);
});

it.each([[0, 1], [1, 0]])("a line that has its text from a join keeps it when a later join into it is undone (#1190), first person %i", (one, other) => {
  const session = new Session(2, [paragraph("c", "cc"), paragraph("a", "A"), paragraph("b", "b")]);
  session.join(one, "b");
  session.remove(other, "a");
  session.sync();
  session.edit(one, { type: "move_block", blockId: "c", parentId: null, index: 1 });
  session.edit(one, { type: "remove_inline", blockId: "b", offset: 0, length: 1 });
  session.edit(one, { type: "insert_inline", blockId: "b", offset: 0, inlines: [{ text: "x" }] });
  session.join(one, "c");
  expect(session.people[one]!.editor.run("undo")).toMatchObject({ ok: true });
  session.sync();
  expect(shown(session.blocks(0))).toEqual(["b:x", "c:cc"]);
});
