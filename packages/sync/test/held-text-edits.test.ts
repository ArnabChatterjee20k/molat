// Editing lines that hold the text of others (#1067). Nothing writes the markers yet, so the tests write them. What an
// editor shows is compared with what `readDoc` reads, which has tests of its own (held-text.test.ts).
import type { Block, Operation, Transaction } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { bindYDoc, readDoc } from "../src/index.ts";
import { SegmentedText, holdEmbed, joinEmbed } from "../src/segments.ts";
import { entry, joinApart, lastOfLine, placeOf, placesIn, putMarker } from "./support/held-text.ts";
import { Session, paragraph, shown, textOf } from "./support/session.ts";

const five = ["a", "b", "c", "d", "e"].map((id) => paragraph(id, id.repeat(3)));
const nested: Block[] = [
  paragraph("a", "aaa"),
  { id: "list", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("b", "bbb"), paragraph("c", "ccc")] }, { id: "j", type: "list_item", children: [paragraph("d", "ddd")] }] },
  { id: "quote", type: "blockquote", children: [paragraph("e", "eee"), paragraph("f", "fff")] },
];

const typed = (blockId: string, offset: number, text: string): Operation => ({ type: "insert_inline", blockId, offset, inlines: [{ text }] });
const withText = (blocks: readonly Block[]): Block[] => blocks.flatMap((block) => [...(block.content === undefined ? [] : [block]), ...withText(block.children ?? [])]);
const structure = ({ id, type, content, children }: Block): unknown => [id, type, content, children?.map(structure)];

/** Someone whose `a` holds `c`: "aaa" and "ccc" in one line. */
function holding(people = 1, blocks: readonly Block[] = five): Session {
  const session = new Session(people, blocks, { showsHeldText: true });
  joinApart(session.people[0]!.ydoc, "c", "a");
  session.sync();
  return session;
}

/** What the editor of a person hears from now on that they didn't do themselves. */
function heardBy(session: Session, person = 0): Transaction[] {
  const heard: Transaction[] = [];
  session.people[person]!.editor.subscribe(({ transaction, isRemote }) => isRemote === true && heard.push(transaction));
  return heard;
}

const lines = (session: Session, person = 0) => shown(session.blocks(person));
const opTypes = (transactions: readonly Transaction[]) => transactions.flatMap(({ ops }) => ops.map(({ type }) => type));

describe("an editor whose line holds another", () => {
  it("hears a join when a line becomes held, and a split when it shows itself again", () => {
    const session = new Session(1, five, { showsHeldText: true });
    const { ydoc } = session.people[0]!;
    const heard = heardBy(session);
    joinApart(ydoc, "c", "a");
    expect(lines(session)).toEqual(["a:aaaccc", "b:bbb", "d:ddd", "e:eee"]);
    expect(opTypes(heard)).toEqual(["merge_block"]);
    heard.length = 0;
    entry(ydoc, "c").delete("joinedAt");
    session.sync();
    expect(lines(session)).toEqual(["a:aaa", "b:bbb", "c:ccc", "d:ddd", "e:eee"]);
    expect(opTypes(heard)[0]).toBe("split_block");
  });

  it("doesn't hold it unless it is asked to", () => {
    const session = new Session(1, five);
    joinApart(session.people[0]!.ydoc, "c", "a");
    session.edit(0, typed("a", 3, "x"));
    session.sync();
    expect(lines(session)).toEqual(["a:aaax", "b:bbb", "c:ccc", "d:ddd", "e:eee"]);
  });

  it.each([0, 2, 3, 4, 6])("types at %s, in the first text where the two meet", (offset) => {
    const session = holding(2);
    session.edit(0, typed("a", offset, "x"));
    session.sync();
    const text = `${"aaaccc".slice(0, offset)}x${"aaaccc".slice(offset)}`;
    expect(lines(session, 1)[0]).toBe(`a:${text}`);
    entry(session.people[0]!.ydoc, "c").delete("joinedAt");
    session.sync();
    expect(lines(session)).toContain(offset <= 3 ? "c:ccc" : `c:${text.slice(3)}`);
  });

  it("cuts and formats across both, and undoes that", () => {
    const session = holding(2);
    session.edit(0, { type: "add_mark", blockId: "a", from: 2, to: 5, mark: { type: "bold" } });
    session.edit(0, { type: "remove_inline", blockId: "a", offset: 1, length: 3 });
    session.sync();
    expect(lines(session, 1)[0]).toBe("a:acc");
    expect(session.blocks(1)[0]!.content).toEqual([{ text: "a" }, { text: "c", marks: [{ type: "bold" }] }, { text: "c" }]);
    session.people[0]!.editor.run("undo");
    session.sync();
    expect(lines(session, 1)[0]).toBe("a:aaaccc");
  });

  it.each([0, 1, 3, 5, 6])("splits at %s, without hearing a correction", (offset) => {
    const session = holding(2);
    const heard = heardBy(session);
    session.edit(0, { type: "split_block", blockId: "a", offset, newBlockId: "n" });
    session.sync();
    expect(lines(session, 1).slice(0, 2)).toEqual([`a:${"aaaccc".slice(0, offset)}`, `n:${"aaaccc".slice(offset)}`]);
    expect(heard).toEqual([]);
  });

  it("gives a held line its own text back where it was joined, with what is typed in it at the same time", () => {
    const session = holding(2);
    session.edit(1, typed("a", 5, "x"));
    session.edit(0, { type: "split_block", blockId: "a", offset: 3, newBlockId: "c" });
    session.sync();
    expect(lines(session)).toEqual(["a:aaa", "c:ccxc", "b:bbb", "d:ddd", "e:eee"]);
  });

  it("removes what it holds along with it, and gives both back on undo", () => {
    const session = holding(2);
    session.remove(0, "a");
    session.sync();
    expect(lines(session, 1)).toEqual(["b:bbb", "d:ddd", "e:eee"]);
    session.people[0]!.editor.run("undo");
    session.sync();
    expect(lines(session, 1)[0]).toBe("a:aaaccc");
  });

  it.each([2, 5])("keeps what someone types at %s when its removal was nobody's choice", (offset) => {
    const session = holding(2);
    session.edit(1, typed("a", offset, "x"));
    const { editor } = session.people[0]!;
    expect(editor.apply({ ops: [{ type: "remove_block", blockId: "a" }], actor: editor.actor, keepsLateText: true }).ok).toBe(true);
    session.sync();
    expect(lines(session, 1)).toEqual([offset < 3 ? "a:x" : "c:x", "b:bbb", "d:ddd", "e:eee"].sort());
  });

  it("is itself joined into another, and joins one to its end", () => {
    const session = holding(2);
    session.join(0, "b");
    session.sync();
    expect(lines(session, 1)).toEqual(["a:aaacccbbb", "d:ddd", "e:eee"]);
    session.edit(0, { type: "merge_block", blockId: "a", intoBlockId: "d" });
    session.sync();
    expect(lines(session, 1)).toEqual(["d:dddaaacccbbb", "e:eee"]);
  });

  it("doesn't double what it holds when a marker that was already there starts to count", () => {
    const session = holding();
    const { ydoc } = session.people[0]!;
    putMarker(ydoc, "e", "later", "c");
    const heard = heardBy(session);
    entry(ydoc, "e").set("joinedAt", "later");
    session.sync();
    expect(lines(session)).toEqual(["a:aaaccceee", "b:bbb", "d:ddd"]);
    expect(opTypes(heard)).toEqual(["merge_block"]);
  });

  it.each([
    ["where the held text starts, which undoes the join", 1, "c", "a:a", "c:cccaa"],
    ["in the held text", 2, "n", "a:ac", "n:ccaa"],
    ["after it", 5, "n", "a:accca", "n:a"],
  ])("takes along the text after the one it holds when it is split %s", (_, offset, newBlockId, first, second) => {
    const session = new Session(2, five, { showsHeldText: true });
    const { ydoc } = session.people[0]!;
    ydoc.transact(() => {
      putMarker(ydoc, "c", "middle", "a", 1);
      entry(ydoc, "c").set("joinedAt", "middle");
    });
    session.sync();
    expect(lines(session, 1)[0]).toBe("a:acccaa");
    const heard = heardBy(session);
    session.edit(0, { type: "split_block", blockId: "a", offset, newBlockId });
    session.sync();
    expect(lines(session, 1).slice(0, 2)).toEqual([first, second]);
    expect(heard).toEqual([]);
  });

  it.each([
    ["before the marker", "b", "e"],
    ["after the marker", "e", "b"],
  ])("keeps what it holds in its line when another split uses that id, with the held text %s", (_, id, holder) => {
    for (const [blockId, offset] of [["d", 2], [holder, 4], [holder, 2], ["a", 1]] as const) {
      const session = new Session(2, five, { showsHeldText: true });
      joinApart(session.people[0]!.ydoc, id, holder);
      session.sync();
      const before = lines(session);
      const heard = heardBy(session);
      session.edit(0, { type: "split_block", blockId, offset, newBlockId: id });
      const at = before.findIndex((line) => line.startsWith(`${blockId}:`));
      const text = before[at]!.slice(2);
      const after = before.toSpliced(at, 1, `${blockId}:${text.slice(0, offset)}`, `${id}:${text.slice(offset)}`);
      expect(lines(session), `${blockId} at ${offset}`).toEqual(after);
      session.sync();
      expect(lines(session, 1)).toEqual(after);
      expect(session.read(session.people[1]!.ydoc).blocks).toEqual(session.blocks(0));
      expect(heard).toEqual([]);
    }
  });

  it("stays the line of its text when a copied join put that in a line that was removed, and it is split in what it holds", () => {
    const session = new Session(3, five, { showsHeldText: true });
    const [first, second] = [session.people[0]!.ydoc, session.people[1]!.ydoc];
    joinApart(first, "c", "d");
    session.edit(2, { type: "merge_block", blockId: "e", intoBlockId: "d" });
    session.remove(0, "d");
    joinApart(second, "b", "d");
    joinApart(first, "a", "b");
    session.sync();
    expect(lines(session)).toEqual(["e:bbbaaaeee"]);
    session.edit(1, { type: "split_block", blockId: "e", offset: 2, newBlockId: "n" });
    expect(lines(session, 1)).toEqual(["e:bb", "n:baaaeee"]);
    expect(shown(session.read(second).blocks)).toEqual(["e:bb", "n:baaaeee"]);
    session.sync();
  });

  // Someone's second update arrives first: what it deletes goes at once, and what it adds waits for the first.
  const formatFirst: Operation = { type: "add_mark", blockId: "d", from: 0, to: 1, mark: { type: "bold" } };
  const secondFirst = 4;

  it("shows only its own text while that of the one it holds is on its way to another place", () => {
    const session = new Session(2, five, { showsHeldText: true });
    joinApart(session.people[0]!.ydoc, "e", "b");
    session.edit(1, formatFirst);
    session.join(1, "e");
    session.deliverOutOfOrder(0, secondFirst);
    expect(session.people[0]!.ydoc.store.pendingStructs).not.toBeNull();
    expect(lines(session)).toContain("b:bbb");
    session.sync();
  });

  it("gives back a held line that someone is moving, when only half of that has arrived", () => {
    const session = new Session(2, nested, { showsHeldText: true });
    const { ydoc } = session.people[0]!;
    joinApart(ydoc, "a", "f");
    session.edit(1, formatFirst);
    session.edit(1, { type: "move_block", blockId: "a", parentId: "quote", index: 0 });
    session.deliverOutOfOrder(0, secondFirst);
    expect(entry(ydoc, "a").has("parent")).toBe(false);
    entry(ydoc, "a").delete("joinedAt");
    expect(shown(withText(session.blocks(0)))).toContain("a:aaa");
    session.sync();
    expect(shown(withText(session.blocks(0)))).toEqual(["b:bbb", "c:ccc", "d:ddd", "a:aaa", "e:eee", "f:fff"]);
  });

  it("is edited where it shows when someone else copied its text at the same time", () => {
    const session = new Session(2, five, { showsHeldText: true, textCapacity: 2 });
    const { ydoc } = session.people[1]!;
    joinApart(ydoc, "c", "a");
    session.join(1, "b");
    session.edit(1, { type: "split_block", blockId: "d", offset: 0, newBlockId: "n" });
    session.edit(1, { type: "split_block", blockId: "n", offset: 3, newBlockId: "m" });
    session.join(0, "c");
    session.deliver(1);
    session.edit(1, { type: "split_block", blockId: "n", offset: 1, newBlockId: "o" });
    session.edit(1, { type: "add_mark", blockId: "c", from: 1, to: 2, mark: { type: "bold" } });
    expect(lines(session, 1)).toContain("c:ccc");
    expect(lines(session, 1)).toEqual(shown(session.read(ydoc).blocks));
    session.sync();
  });
});

it("keeps the markers of a text as the same objects when it is edited, as what they show goes by that", () => {
  const segments = new SegmentedText();
  segments.apply([{ insert: { block: "a", boundary: "t" } }, { insert: "aaa" }, { insert: holdEmbed({ block: "b", token: "1" }) }, { insert: "zz" }] as Parameters<SegmentedText["apply"]>[0]);
  const [hold] = segments.segmentOf("t")!.holds;
  expect(hold).toBeDefined();
  segments.apply([{ retain: 2 }, { insert: "x" }]);
  segments.apply([{ retain: 6 }, { delete: 1 }]);
  expect(segments.segmentOf("t")!.holds[0]).toBe(hold);
});

/** What someone does next. Which block, and where in it, is taken from the numbers. */
const step = fc.record({ person: fc.nat(2), kind: fc.nat(15), block: fc.nat(30), other: fc.nat(30), at: fc.nat(30), length: fc.nat(30) });

describe("words typed in a line that is joined and removed at the same moment", () => {
  const all = (session: Session) => session.people.map((_, person) => lines(session, person));
  /** Ann types in `c` and joins it to `a`, while Ben removes it. */
  function removed(people = 2): Session {
    const session = new Session(people, five, { showsHeldText: true });
    session.edit(0, typed("c", 3, "new"));
    joinApart(session.people[0]!.ydoc, "c", "a");
    session.remove(1, "c");
    return session;
  }
  /** Everyone gets everything, and has what `readDoc` reads. */
  function settled(session: Session): readonly string[] {
    session.sync();
    const [first, ...others] = all(session);
    for (const other of others) expect(other).toEqual(first);
    for (const { ydoc } of session.people) {
      expect(shown(session.read(ydoc).blocks)).toEqual(first);
      // The id it is held under is never stored: end markers name blocks there were.
      const names = [...ydoc.getMap<Y.Text>("texts").values()].flatMap((text) => (text.toDelta() as { insert: { end?: true; block?: string } }[]).flatMap(({ insert }) => (insert.end === true && insert.block !== undefined ? [insert.block] : [])));
      for (const name of names) expect(name).toMatch(/^[a-z]$/);
    }
    return first!;
  }

  it("stay where it was joined, without what was removed", () => {
    expect(settled(removed())).toEqual(["a:aaanew", "b:bbb", "d:ddd", "e:eee"]);
  });

  it("stay whether the join or the removal arrives first, and hidden without the option", () => {
    const session = removed();
    const [ann, ben] = session.people.map(({ ydoc }) => Y.encodeStateAsUpdate(ydoc)) as [Uint8Array, Uint8Array];
    for (const updates of [[ann, ben], [ben, ann]]) {
      const ydoc = new Y.Doc();
      for (const update of updates) Y.applyUpdate(ydoc, update);
      expect(shown(readDoc(ydoc, undefined, { showsHeldText: true }).blocks)).toEqual(["a:aaanew", "b:bbb", "d:ddd", "e:eee"]);
      expect(shown(readDoc(ydoc).blocks)).toEqual(["a:aaa", "b:bbb", "d:ddd", "e:eee"]);
    }
  });

  it.each([
    ["before", ["undo"], ["a:aaanew", "b:bbb", "c:ccc", "d:ddd", "e:eee"]],
    ["after", ["undo"], ["a:aaanew", "b:bbb", "c:ccc", "d:ddd", "e:eee"]],
    ["before", ["undo", "redo"], ["a:aaanew", "b:bbb", "d:ddd", "e:eee"]],
    ["after", ["undo", "redo"], ["a:aaanew", "b:bbb", "d:ddd", "e:eee"]],
  ] as const)("stay once when the removal is undone %s they arrive (%s)", (when, steps, expected) => {
    const session = removed();
    if (when === "after") session.sync();
    for (const step of steps) session.people[1]!.editor.run(step);
    expect(settled(session)).toEqual(expected);
  });

  it("show once when two people joined it to different lines", () => {
    const session = removed(3);
    joinApart(session.people[2]!.ydoc, "c", "d");
    expect(settled(session)).toEqual(["a:aaanew", "b:bbb", "d:ddd", "e:eee"]);
    // They go with the line that shows them, not to the other.
    session.remove(2, "a");
    expect(settled(session)).toEqual(["b:bbb", "d:ddd", "e:eee"]);
  });

  it("go to the other line when the first of the two is joined to one after it", () => {
    const session = removed(3);
    joinApart(session.people[2]!.ydoc, "c", "b");
    expect(settled(session)).toEqual(["a:aaanew", "b:bbb", "d:ddd", "e:eee"]);
    session.edit(0, { type: "merge_block", blockId: "a", intoBlockId: "e" });
    expect(settled(session)).toEqual(["b:bbbnew", "d:ddd", "e:eeeaaa"]);
  });

  it("go to the line before when a third person joined the removed one to that, once this arrives", () => {
    const session = removed(3);
    session.edit(2, { type: "merge_block", blockId: "c", intoBlockId: "b" });
    const [ann, ben] = session.people.map(({ ydoc }) => Y.encodeStateAsUpdate(ydoc)) as [Uint8Array, Uint8Array];
    Y.applyUpdate(session.people[1]!.ydoc, ann, "peer");
    Y.applyUpdate(session.people[0]!.ydoc, ben, "peer");
    expect(lines(session)[0]).toBe("a:aaanew");
    expect(settled(session)).toEqual(["a:aaa", "b:bbbnew", "d:ddd", "e:eee"]);
  });

  it.each<[string, Operation | "remove", readonly string[]]>([
    ["typed in", typed("a", 4, "!"), ["a:aaan!ew", "b:bbb"]],
    ["cut across", { type: "remove_inline", blockId: "a", offset: 2, length: 2 }, ["a:aaew", "b:bbb"]],
    ["split in them", { type: "split_block", blockId: "a", offset: 4, newBlockId: "n" }, ["a:aaan", "n:ew", "b:bbb"]],
    ["split before them, with the id of the removed line", { type: "split_block", blockId: "a", offset: 3, newBlockId: "c" }, ["a:aaa", "c:new", "b:bbb"]],
    ["given the next line", { type: "merge_block", blockId: "b", intoBlockId: "a" }, ["a:aaanewbbb"]],
    ["given a line further on", { type: "merge_block", blockId: "d", intoBlockId: "a" }, ["a:aaanewddd", "b:bbb"]],
    ["left alone, and those around the removed one are joined", { type: "merge_block", blockId: "d", intoBlockId: "b" }, ["a:aaanew", "b:bbbddd"]],
    ["joined to another line", { type: "merge_block", blockId: "a", intoBlockId: "b" }, ["b:bbbaaanew"]],
    ["removed", "remove", ["b:bbb"]],
  ])("are edited like the rest when the line is %s", (_, op, expected) => {
    for (const person of [0, 1]) {
      const session = removed();
      session.sync();
      const heard = heardBy(session, person);
      if (op === "remove") session.remove(person, "a");
      else session.edit(person, op);
      expect(settled(session)).toEqual([...expected, ...(op !== "remove" && op.type === "merge_block" && op.blockId === "d" ? [] : ["d:ddd"]), "e:eee"]);
      expect(heard).toEqual([]);
    }
  });

  it.each<[string, (ydoc: Y.Doc) => { text: string; token: string } | undefined]>([
    ["is nowhere", () => ({ text: "none", token: "none" })],
    ["is another line's", (ydoc) => placeOf(ydoc, "b")],
    ["is that of the line it is in", (ydoc) => placeOf(ydoc, "a")],
    ["has a boundary of another shared text", (ydoc) => ({ text: "none", token: placeOf(ydoc, "b")!.token })],
  ])("aren't looked for at a place that %s", (_, placeAt) => {
    const session = new Session(2, five, { showsHeldText: true });
    const { ydoc } = session.people[0]!;
    putMarker(ydoc, "gone", "t", "a", 1, placeAt(ydoc));
    putMarker(ydoc, "gone", "t", "d", 1, placeAt(ydoc));
    expect(settled(session)).toEqual(five.map((block) => `${block.id}:${textOf(block)}`));
  });

  it("show at a marker that says where they are but names another line, once theirs is removed", () => {
    const session = new Session(2, five, { showsHeldText: true });
    putMarker(session.people[0]!.ydoc, "e", "t", "a", Infinity, placeOf(session.people[0]!.ydoc, "c"));
    session.sync();
    session.edit(0, typed("c", 3, "new"));
    session.remove(1, "c");
    expect(settled(session)).toEqual(["a:aaanew", "b:bbb", "d:ddd", "e:eee"]);
  });

  it("stay hidden when what is left of removed lines holds each other in a ring", () => {
    const session = new Session(2, five, { showsHeldText: true });
    const [ann] = session.people;
    session.edit(0, typed("b", 3, "x"));
    session.edit(0, typed("c", 3, "y"));
    putMarker(ann!.ydoc, "b", "t", "c");
    putMarker(ann!.ydoc, "c", "t", "b");
    for (const id of ["b", "c"]) session.remove(1, id);
    expect(settled(session)).toEqual(["a:aaa", "d:ddd", "e:eee"]);
  });
});

describe("random histories of lines that hold others", () => {
  const kinds = ["hold", "type", "split", "cut", "bold", "join", "remove", "undo", "redo", "deliver"] as const;
  type Kind = (typeof kinds)[number] | "stray" | "shuffled";

  /** Runs a history. After every step, that person's editor has to show what `readDoc` reads, and carets have to come back. */
  function run(people: number, blocks: readonly Block[], textCapacity: number, does: readonly Kind[], steps: readonly { person: number; kind: number; block: number; other: number; at: number; length: number }[]): { session: Session; added: string[]; heard: Transaction[] } {
    const session = new Session(people, blocks, { showsHeldText: true, textCapacity });
    const added: string[] = [];
    const heard: Transaction[] = [];
    for (const [n, each] of steps.entries()) {
      const person = each.person % people;
      const { ydoc, editor } = session.people[person]!;
      const all = withText(session.blocks(person));
      if (all.length === 0) continue;
      const [block, other] = [all[each.block % all.length]!, all[each.other % all.length]!];
      const text = textOf(block);
      const at = each.at % (text.length + 1);
      const length = Math.min(each.length % 4, text.length - at);
      const kind = does[each.kind % does.length]!;
      const own: Transaction[] = [];
      const stop = kind === "hold" || kind === "stray" || kind === "deliver" || kind === "shuffled" ? undefined : editor.subscribe(({ transaction, isRemote }) => isRemote === true && own.push(transaction));
      if (kind === "hold") {
        const last = lastOfLine(ydoc, other.id);
        if (block !== other && last !== block.id) joinApart(ydoc, block.id, last, `${n} ${block.id}>${last}`);
      } else if (kind === "stray") putMarker(ydoc, block.id, (entry(ydoc, block.id).get("joinedAt") as string | undefined) ?? "none", other.id, each.at, placesIn(ydoc)[each.length * 3]);
      else if (kind === "type") {
        const letter = String.fromCharCode(0x4e00 + n);
        expect(session.edit(person, typed(block.id, at, letter))).toBe(true);
        added.push(letter);
      } else if (kind === "split") {
        // Sometimes the id of a line that another holds, as undoing a join does.
        const heldIds = [...ydoc.getMap<Y.Map<unknown>>("blocks")].filter(([id, stored]) => stored.has("joinedAt") && !all.some((shownBlock) => shownBlock.id === id)).map(([id]) => id).sort();
        session.edit(person, { type: "split_block", blockId: block.id, offset: at, newBlockId: (each.length % 2 === 0 ? undefined : heldIds[each.other % heldIds.length]) ?? `n${n}` });
      }
      else if (kind === "cut" && length > 0) session.edit(person, { type: "remove_inline", blockId: block.id, offset: at, length });
      else if (kind === "bold" && length > 0) session.edit(person, { type: "add_mark", blockId: block.id, from: at, to: at + length, mark: { type: "bold" } });
      else if (kind === "join" && block !== other) session.edit(person, { type: "merge_block", blockId: block.id, intoBlockId: other.id });
      else if (kind === "remove" && all.length > 1) session.remove(person, block.id);
      else if (kind === "undo" || kind === "redo") editor.run(kind);
      else if (kind === "deliver") session.deliver(person, each.at);
      else if (kind === "shuffled") session.deliverOutOfOrder(person, each.at);
      stop?.();
      heard.push(...own);
      // While Yjs holds updates back, `readDoc` can't know what an editor saw before.
      if (ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null) continue;
      expect(session.blocks(person).map(structure)).toEqual(session.read(ydoc).blocks.map(structure));
    }
    session.sync();
    for (const { ydoc } of session.people) {
      const binding = bindYDoc(ydoc, { showsHeldText: true, onRemoteTransaction: () => {} });
      for (const block of withText(session.read(ydoc).blocks)) {
        for (let offset = 0; offset <= textOf(block).length; offset++) expect(binding.resolveAnchor(binding.anchorPoint({ blockId: block.id, offset }))).toEqual({ blockId: block.id, offset });
      }
      binding.destroy();
    }
    return { session, added, heard };
  }
  // Six tests share the runs: a history takes about 7 ms.
  const runs = Math.ceil(propertyRuns() / 4);
  const steps = fc.array(step, { maxLength: 14 });
  const capacity = fc.constantFrom(2, 128);
  const documents = fc.constantFrom(five, nested);
  const lettersOf = (blocks: readonly Block[]) => withText(blocks).flatMap((block) => [...textOf(block)]).sort();

  it("show what readDoc reads, for two and three people", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 3 }), documents, capacity, steps, (people, blocks, textCapacity, history) => {
        run(people, blocks, textCapacity, kinds, history);
      }),
      { numRuns: runs },
    );
  });

  it("show what readDoc reads when markers are put anywhere, twice and with tokens of others", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 3 }), documents, capacity, steps, (people, blocks, textCapacity, history) => {
        run(people, blocks, textCapacity, [...kinds, "stray", "stray"], history);
      }),
      { numRuns: runs },
    );
  });

  it("show the same in the end when updates arrive late, twice and out of order", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 3 }), documents, capacity, steps, (people, blocks, textCapacity, history) => {
        run(people, blocks, textCapacity, [...kinds, "shuffled", "shuffled", "shuffled"], history);
      }),
      { numRuns: runs },
    );
  });

  it("lose no letter and double none when lines are held, split and typed in", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 3 }), documents, capacity, steps, (people, blocks, textCapacity, history) => {
        const { session, added } = run(people, blocks, textCapacity, people === 1 ? ["hold", "type", "bold", "split", "deliver"] : ["hold", "type", "bold", "deliver"], history);
        expect(lettersOf(session.blocks(0))).toEqual([...lettersOf(blocks), ...added].sort());
      }),
      { numRuns: runs },
    );
  });

  it("lose only letters of lines that someone else removes, whatever was joined to them at the same time", () => {
    fc.assert(
      fc.property(documents, capacity, steps, (blocks, textCapacity, history) => {
        const session = new Session(2, blocks, { showsHeldText: true, textCapacity });
        const added = new Set<string>();
        const removed = new Set<string>();
        for (const [n, { person, kind, block, other, at }] of history.entries()) {
          const all = withText(session.blocks(person % 2));
          const [one, two] = [all[block % all.length]!, all[other % all.length]!];
          if (person % 2 === 1) {
            if (all.length > 1 && removed.size < 4) {
              removed.add(one.id);
              session.remove(1, one.id);
            }
          } else if (kind % 2 === 0) {
            const letter = String.fromCharCode(0x4e00 + n);
            session.edit(0, typed(one.id, at % (textOf(one).length + 1), letter));
            added.add(letter);
          } else {
            const { ydoc } = session.people[0]!;
            const last = lastOfLine(ydoc, two.id);
            if (one !== two && last !== one.id) joinApart(ydoc, one.id, last, `${n} ${one.id}>${last}`);
          }
        }
        const lineOf = new Map(withText(session.blocks(0)).flatMap((block) => [...textOf(block)].filter((letter) => added.has(letter)).map((letter) => [letter, block.id])));
        session.sync();
        const left = lettersOf(session.blocks(0)).filter((letter) => added.has(letter));
        expect(new Set(left).size).toBe(left.length);
        for (const letter of added) if (!left.includes(letter)) expect(removed).toContain(lineOf.get(letter));
      }),
      { numRuns: runs },
    );
  });

  it("never correct what someone alone did", () => {
    fc.assert(
      fc.property(documents, capacity, steps, (blocks, textCapacity, history) => {
        expect(run(1, blocks, textCapacity, ["hold", "type", "split", "cut", "bold"], history).heard).toEqual([]);
      }),
      { numRuns: runs },
    );
  });
});

describe("takes time in proportion to the text for", () => {
  const count = 5_000;
  const chain = Array.from({ length: count }, (_, i) => paragraph(`p${i}`, "some words"));
  const update = (() => {
    const ydoc = new Y.Doc();
    bindYDoc(ydoc, { onRemoteTransaction: () => {} }).applyOperations(chain.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
    return Y.encodeStateAsUpdate(ydoc);
  })();
  /** A document where every line that `into` names a holder for is held in the text of that one. */
  function stored(into: (index: number) => number | undefined, held: "stored" | "gone" | "same" = "stored"): Uint8Array {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, update);
    const owners = new Map([...ydoc.getMap<Y.Map<unknown>>("blocks")].map(([id, each]) => [each.get("boundary"), id]));
    const heldIn = new Map<string, number[]>();
    for (let i = 0; i < count; i++) if (into(i) !== undefined) heldIn.set(`p${into(i)}`, [...(heldIn.get(`p${into(i)}`) ?? []), i]);
    const places = chain.map(({ id }) => placeOf(ydoc, id)!);
    ydoc.transact(() => {
      for (const text of ydoc.getMap<Y.Text>("texts").values()) {
        const delta: { retain?: number; insert?: object }[] = [];
        for (const { insert } of text.toDelta() as { insert: string | { boundary?: string } }[]) {
          delta.push({ retain: typeof insert === "string" ? insert.length : 1 });
          if (typeof insert !== "string" && insert.boundary !== undefined) for (const i of heldIn.get(owners.get(insert.boundary)!) ?? []) delta.push({ insert: holdEmbed({ block: `p${i}`, token: `t${i}`, place: places[held === "same" ? 1 : i]! }) });
          if (held === "same" && typeof insert !== "string" && insert.boundary === places[1]!.token) for (let i = 2; i < count; i++) delta.push({ insert: joinEmbed(`p${i}`) });
        }
        text.applyDelta(delta);
      }
      for (const ids of heldIn.values()) {
        for (const i of ids) {
          if (held === "stored") entry(ydoc, `p${i}`).set("joinedAt", `t${i}`);
          else ydoc.getMap("blocks").delete(`p${i}`);
        }
      }
    });
    return Y.encodeStateAsUpdate(ydoc);
  }

  it.each<[string, (index: number) => number | undefined, ("stored" | "gone" | "same")?]>([
    ["a chain where each line holds the next", (i) => (i === 0 ? undefined : i - 1)],
    ["one line that holds all others", (i) => (i === 0 ? undefined : 0)],
    ["a ring", (i) => (i + count - 1) % count],
    ["pairs", (i) => (i % 2 === 1 ? i - 1 : undefined)],
    ["one line with what is left of all others", (i) => (i === 0 ? undefined : 0), "gone"],
    ["a chain of what is left of lines", (i) => (i === 0 ? undefined : i - 1), "gone"],
    ["one line whose markers all name one removed line, joined to many others", (i) => (i === 0 ? undefined : 0), "same"],
  ])("opening, typing in and splitting %s", (_, into, held = "stored") => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, stored(into, held));
    let splits = 0;
    const openAndEdit = (): void => {
      const binding = bindYDoc(ydoc, { showsHeldText: true, onRemoteTransaction: () => {} });
      binding.applyOperations([typed("p0", 3, "x"), { type: "split_block", blockId: "p0", offset: 5, newBlockId: `n${splits++}` }]);
      binding.destroy();
    };
    openAndEdit();
    const { ms } = timeFastest(openAndEdit);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("hearing what someone else types in a line that holds another, whatever the number of such lines", () => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, stored((i) => (i % 2 === 1 ? i - 1 : undefined)));
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
    const updates: Uint8Array[] = [];
    other.on("update", (update: Uint8Array) => updates.push(update));
    const typing = bindYDoc(other, { showsHeldText: true, onRemoteTransaction: () => {} });
    const keystrokes = 100;
    for (let i = 0; i < 4 * keystrokes; i++) typing.applyOperations([typed("p0", 3 + i, "x")]);
    let heard = 0;
    const binding = bindYDoc(ydoc, { showsHeldText: true, onRemoteTransaction: () => heard++ });
    const hear = (): void => updates.splice(0, keystrokes).forEach((update) => Y.applyUpdate(ydoc, update));
    hear();
    const { ms } = timeFastest(hear);
    expect(heard).toBe(4 * keystrokes);
    expect(ms).toBeLessThan(timeBudgetMs() / 4);
    binding.destroy();
    typing.destroy();
  });
});
