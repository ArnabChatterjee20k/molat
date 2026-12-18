// Property: comment anchors and suggestions (the `comment`, `insertion` and `deletion` marks) on
// 2–3 editors, each bound to its own Y.Doc, through typing, deletion, splits, joins, undo, comments,
// accept, reject and suggestion mode. After every update is delivered:
// - every editor's Doc equals every Y.Doc (block suggestions aside: sync doesn't carry them yet, #540), and is valid for the schema;
// - every review mark is well-formed, and one suggestion has one author;
// - no text is duplicated or resurrected: only an undo puts removed text back.
// The marks also keep their meaning, whether the editors take turns or edit concurrently (#527):
// - a review mark stays on its text until a command removes it (removeComment, accept, reject, undo);
// - a suggestion mark never reaches text that the editor adding it saw and left out;
// - text whose suggestion was accepted or rejected doesn't get that suggestion back, unless an
//   editor that hadn't seen the accept or reject gives it back, or undoes its own accept or reject
//   of the same suggestion made concurrently.
//
// Every character typed is unique (a fresh CJK code unit), so the checks can follow text by character.
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import {
  COMMENT_MARK,
  DELETION_MARK,
  INSERTION_MARK,
  contentLength,
  createEditor,
  defaultSchemaSpec,
  findCommentThreads,
  findSuggestions,
  isAuthor,
  isReviewId,
  isTextRun,
  textBlocks,
  validateDoc,
  type Actor,
  type Attrs,
  type Block,
  type Doc,
  type Editor,
  type Inline,
  type Mark,
  type Operation,
  type Result,
  type Selection,
} from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc, type YDocBinding } from "../src/index.ts";

const schema = defaultSchemaSpec;
const fromNetwork = Symbol("network");

/** Small deterministic generator (mulberry32): one seed drives every choice of one step. */
function random(seed: number): (n: number) => number {
  let state = seed >>> 0;
  return (n) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

// Block ids (splitBlock) and suggestion ids come from crypto.getRandomValues; a run seeds them so
// a counterexample replays exactly.
const webCrypto = (globalThis as unknown as { crypto: { getRandomValues(array: Uint8Array): Uint8Array } }).crypto;
let idPick: (n: number) => number = random(0);

beforeEach(() => {
  vi.spyOn(webCrypto, "getRandomValues").mockImplementation((array: Uint8Array) => {
    for (let i = 0; i < array.length; i++) array[i] = idPick(256);
    return array;
  });
  vi.spyOn(Math, "random").mockImplementation(() => idPick(1 << 30) / (1 << 30));
});

afterEach(() => {
  vi.restoreAllMocks();
});

const actors: readonly Actor[] = [
  { kind: "user", id: "ann" },
  { kind: "user", id: "ben" },
  { kind: "agent", id: "helper", model: "m1", runId: "run-1" },
];

function authorOf(actor: Actor): Attrs {
  return { kind: actor.kind, id: actor.id, ...(actor.model !== undefined ? { model: actor.model } : {}), ...(actor.runId !== undefined ? { runId: actor.runId } : {}) };
}

// ---- Replicas: real editors bound to their own Y.Docs, synced in memory --------------------------

interface Replica {
  readonly index: number;
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  readonly binding: YDocBinding;
}

interface Message {
  readonly to: Replica;
  readonly update: Uint8Array;
}

class Room {
  readonly replicas: Replica[] = [];
  readonly inFlight: Message[] = [];
  /** The clock every editor reads, for grouping typing into undo steps. */
  time = 0;

  constructor(count: number, seedOps: readonly Operation[]) {
    const ydocs = Array.from({ length: count }, (_, i) => {
      const ydoc = new Y.Doc();
      ydoc.clientID = i + 1;
      return ydoc;
    });
    const writer = bindYDoc(ydocs[0]!, { schema, onRemoteTransaction: () => {} });
    writer.applyOperations(seedOps);
    writer.destroy();
    for (const ydoc of ydocs.slice(1)) Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(ydocs[0]!), fromNetwork);
    ydocs.forEach((ydoc, index) => {
      const editor = createEditor({ doc: readDoc(ydoc, schema), actor: actors[index]!, now: () => this.time });
      const binding = bindEditor(ydoc, editor, { schema });
      const replica: Replica = { index, ydoc, editor, binding };
      ydoc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin === fromNetwork) return;
        for (const other of this.replicas) if (other !== replica) this.inFlight.push({ to: other, update });
      });
      this.replicas.push(replica);
    });
  }

  /** Delivers one update in flight, any of them (Yjs allows any order). */
  deliver(pick: number): void {
    if (this.inFlight.length === 0) return;
    const [message] = this.inFlight.splice(pick % this.inFlight.length, 1);
    Y.applyUpdate(message!.to.ydoc, message!.update, fromNetwork);
  }

  settle(picks: readonly number[]): void {
    let i = 0;
    while (this.inFlight.length > 0) this.deliver(picks[i++ % Math.max(picks.length, 1)] ?? 0);
  }

  destroy(): void {
    for (const replica of this.replicas) replica.binding.destroy();
  }
}

function isHoldingPeerUpdates(replica: Replica): boolean {
  return replica.ydoc.store.pendingStructs !== null || replica.ydoc.store.pendingDs !== null;
}

// ---- Following text by character ----------------------------------------------------------------

/** The review marks on a character, as "type:id". */
function reviewKey(mark: Mark): string | null {
  if (mark.type === COMMENT_MARK) return `${COMMENT_MARK}:${String(mark.attrs?.thread)}`;
  if (mark.type === INSERTION_MARK || mark.type === DELETION_MARK) return `${mark.type}:${String(mark.attrs?.suggestion)}`;
  return null;
}

function isSuggestionKey(key: string): boolean {
  return key.startsWith(`${INSERTION_MARK}:`) || key.startsWith(`${DELETION_MARK}:`);
}

interface Seen {
  count: number;
  readonly keys: Set<string>;
}

/** Every character in the doc: how often it occurs and its review marks. */
function scan(doc: Doc): Map<string, Seen> {
  const chars = new Map<string, Seen>();
  for (const block of textBlocks(doc)) {
    for (const inline of block.content ?? []) {
      if (!isTextRun(inline)) continue;
      const keys = (inline.marks ?? []).map(reviewKey).filter((key): key is string => key !== null);
      for (const char of inline.text) {
        const seen = chars.get(char);
        if (seen) {
          seen.count++;
          for (const key of keys) seen.keys.add(key);
        } else chars.set(char, { count: 1, keys: new Set(keys) });
      }
    }
  }
  return chars;
}

/** When a step ran: what its replica had seen, and the replica's clock after it. */
interface Moment {
  readonly replica: number;
  readonly client: number;
  readonly seen: Map<number, number>;
  readonly clock: number;
}

/** Whether the step at `a` had seen everything the step at `b` wrote. */
function hasSeen(a: Moment, b: Moment): boolean {
  return a.client === b.client ? a.clock >= b.clock : (a.seen.get(b.client) ?? 0) >= b.clock;
}

/** What the replicas did, for the checks once everything is delivered. */
class Ledger {
  /** Review marks a local command put on each character (marks that reach it only through sync are not here). */
  readonly given = new Map<string, Set<string>>();
  /** When each review mark was given to each character ("char key"). */
  readonly givenAt = new Map<string, Moment[]>();
  /** For each suggestion mark a local command put on text: the characters that editor had and left without it. */
  readonly leftOut = new Map<string, Set<string>>();
  /** Characters a local command removed. */
  readonly removed = new Set<string>();
  /** How many times an undo put each character back. */
  readonly restored = new Map<string, number>();
  /** Review marks a command was meant to remove (removeComment, accept, reject, or an undo that took them off). */
  readonly released = new Set<string>();
  /** Each accept or reject: the characters that had the suggestion in the resolving editor. */
  readonly resolved: { replica: number; keys: [string, string]; chars: string[]; isUndone: boolean; at: Moment }[] = [];
  private next = 0x4e00;

  fresh(length: number): string {
    let text = "";
    for (let i = 0; i < length; i++) text += String.fromCharCode(this.next++);
    return text;
  }

  give(char: string, key: string, at?: Moment): void {
    let keys = this.given.get(char);
    if (!keys) this.given.set(char, (keys = new Set()));
    keys.add(key);
    if (at === undefined) return;
    const moments = this.givenAt.get(`${char} ${key}`);
    if (moments) moments.push(at);
    else this.givenAt.set(`${char} ${key}`, [at]);
  }
}

// ---- Steps ----------------------------------------------------------------------------------------

type ActionKind = "type" | "delete" | "backspace" | "comment" | "uncomment" | "split" | "join" | "undo" | "accept" | "reject" | "mode";
type Profile = readonly (readonly [ActionKind, number])[];

/** Mostly editing around the review marks. */
const editing: Profile = [
  ["type", 4],
  ["delete", 2],
  ["backspace", 1],
  ["comment", 2],
  ["uncomment", 1],
  ["split", 2],
  ["join", 2],
  ["undo", 3],
  ["accept", 1],
  ["reject", 1],
  ["mode", 2],
];

/** Mostly resolving suggestions while others type and undo. */
const resolving: Profile = [
  ["type", 3],
  ["delete", 1],
  ["comment", 1],
  ["undo", 2],
  ["accept", 3],
  ["reject", 3],
  ["mode", 1],
];

function choose(profile: Profile, pick: (n: number) => number): ActionKind {
  let at = pick(profile.reduce((sum, [, weight]) => sum + weight, 0));
  for (const [kind, weight] of profile) {
    if (at < weight) return kind;
    at -= weight;
  }
  return profile[0]![0];
}

/** Codes a command may fail with here; any other failure is a bug. */
const expectedFailures = new Set(["command_not_applicable", "suggestion_unsupported", "nothing_to_undo", "undo_conflict"]);

const threads = ["t0", "t1", "t2"];

/** How many times each kind of step succeeded, so a property can show it did more than fail. */
const succeeded = new Map<ActionKind, number>();

/** Runs a property, then checks that every kind of step in its profile succeeded at least once. */
function assertCovering<Ts>(profile: Profile, property: fc.IProperty<Ts>): void {
  succeeded.clear();
  fc.assert(property, { numRuns: propertyRuns() });
  for (const [kind] of profile) expect(succeeded.get(kind) ?? 0, `${kind} steps that succeeded`).toBeGreaterThan(0);
}

function act(room: Room, replica: Replica, seed: number, profile: Profile, ledger: Ledger): void {
  const pick = random(seed);
  const editor = replica.editor;
  const kind = choose(profile, pick);
  room.time += pick(2) === 0 ? 10 : 5000;
  const blocks: Block[] = [...textBlocks(editor.doc)];
  if (blocks.length === 0) return;
  const block = blocks[pick(blocks.length)]!;
  const length = contentLength(block.content!);
  const a = pick(length + 1);
  const b = pick(length + 1);
  const range: Selection = { kind: "text", anchor: { blockId: block.id, offset: Math.min(a, b) }, head: { blockId: block.id, offset: Math.max(a, b) } };
  const caret: Selection = { kind: "text", anchor: { blockId: block.id, offset: a }, head: { blockId: block.id, offset: a } };
  const start: Selection = { kind: "text", anchor: { blockId: block.id, offset: 0 }, head: { blockId: block.id, offset: 0 } };
  const at = (selectionAfter: Selection) => ({ before: { ops: [], selectionAfter } });

  const before = scan(editor.doc);
  const seenBefore = new Map(Y.decodeStateVector(Y.encodeStateVector(replica.ydoc)));
  let resolvedKeys: [string, string] | null = null;
  let result: Result;
  switch (kind) {
    case "type":
      result = editor.run("insertText", { text: ledger.fresh(1 + pick(3)) }, at(pick(2) === 0 ? caret : range));
      break;
    case "delete":
      result = editor.run("deleteSelection", undefined, at(range));
      break;
    case "backspace":
      result = editor.run("deleteBackward", undefined, at(caret));
      break;
    case "comment": {
      // addComment stays out of undo, so it takes no `before`: select first.
      const selected = editor.apply({ ops: [], actor: editor.actor, selectionAfter: range, addToHistory: false });
      if (!selected.ok) throw new Error(`selecting on r${replica.index} failed: ${selected.error.code}`);
      result = editor.run("addComment", { thread: threads[pick(threads.length)]! });
      break;
    }
    case "uncomment": {
      const anchored = findCommentThreads(editor.doc);
      if (anchored.length === 0) return;
      const thread = anchored[pick(anchored.length)]!.thread;
      ledger.released.add(`${COMMENT_MARK}:${thread}`);
      result = editor.run("removeComment", { thread });
      break;
    }
    case "split":
      result = editor.run("splitBlock", undefined, at(caret));
      break;
    case "join":
      result = editor.run("joinBackward", undefined, at(start));
      break;
    case "undo":
      result = editor.run("undo");
      break;
    case "accept":
    case "reject": {
      const suggestions = findSuggestions(editor.doc);
      if (suggestions.length === 0) return;
      const id = suggestions[pick(suggestions.length)]!.id;
      resolvedKeys = [`${INSERTION_MARK}:${id}`, `${DELETION_MARK}:${id}`];
      result = editor.run(kind === "accept" ? "acceptSuggestion" : "rejectSuggestion", { suggestion: id });
      break;
    }
    case "mode":
      result = editor.run("setSuggesting", { on: !editor.isActive("suggesting") });
      break;
    default:
      return;
  }
  if (!result.ok) {
    if (!expectedFailures.has(result.error.code)) throw new Error(`${kind} on r${replica.index} failed: ${result.error.code}: ${result.error.message}`);
    return;
  }

  succeeded.set(kind, (succeeded.get(kind) ?? 0) + 1);
  const moment: Moment = { replica: replica.index, client: replica.ydoc.clientID, seen: seenBefore, clock: Y.getState(replica.ydoc.store, replica.ydoc.clientID) };
  const after = scan(editor.doc);
  const added = new Set<string>();
  for (const char of before.keys()) if (!after.has(char)) ledger.removed.add(char);
  for (const [char, seen] of after) {
    const was = before.get(char);
    if (kind === "undo" && seen.count > (was?.count ?? 0)) ledger.restored.set(char, (ledger.restored.get(char) ?? 0) + seen.count - (was?.count ?? 0));
    for (const key of seen.keys) {
      if (was?.keys.has(key)) continue;
      ledger.give(char, key, moment);
      if (isSuggestionKey(key)) added.add(key);
    }
    if (kind === "undo") for (const key of was?.keys ?? []) if (!seen.keys.has(key)) ledger.released.add(key);
  }
  for (const key of added) {
    let chars = ledger.leftOut.get(key);
    if (!chars) ledger.leftOut.set(key, (chars = new Set()));
    for (const [char, seen] of after) if (!seen.keys.has(key)) chars.add(char);
  }
  if (kind === "undo") for (const resolve of ledger.resolved) if (resolve.replica === replica.index) resolve.isUndone = true;
  if (resolvedKeys) {
    const keys = resolvedKeys;
    for (const key of keys) ledger.released.add(key);
    const chars = [...before].filter(([, seen]) => keys.some((key) => seen.keys.has(key))).map(([char]) => char);
    ledger.resolved.push({ replica: replica.index, keys, chars, isUndone: false, at: moment });
  }
}

// ---- The starting document -----------------------------------------------------------------------

function run(text: string, marks: Mark[] = []): Inline {
  return marks.length > 0 ? { text, marks } : { text };
}

function seedOps(ledger: Ledger): Operation[] {
  const insertion = (suggestion: string, actor: Actor): Mark => ({ type: INSERTION_MARK, attrs: { suggestion, author: authorOf(actor) } });
  const deletion = (suggestion: string, actor: Actor): Mark => ({ type: DELETION_MARK, attrs: { suggestion, author: authorOf(actor) } });
  const comment = (thread: string): Mark => ({ type: COMMENT_MARK, attrs: { thread } });
  const blocks: Block[] = [
    { id: "p0", type: "paragraph", content: [run(ledger.fresh(4)), run(ledger.fresh(4), [comment("t0")])] },
    {
      id: "p1",
      type: "paragraph",
      content: [
        run(ledger.fresh(2)),
        run(ledger.fresh(2), [deletion("s0", actors[0]!)]),
        run(ledger.fresh(2), [insertion("s0", actors[0]!)]),
        run(ledger.fresh(2), [comment("t1"), deletion("s1", actors[1]!)]),
        run(ledger.fresh(2)),
      ],
    },
    { id: "h0", type: "heading", attrs: { level: 1 }, content: [run(ledger.fresh(2)), run(ledger.fresh(2), [comment("t1"), comment("t2")])] },
    { id: "p2", type: "paragraph", content: [run(ledger.fresh(2), [insertion("s2", actors[2]!)]), run(ledger.fresh(3), [insertion("s3", actors[1]!)])] },
  ];
  for (const block of blocks) {
    for (const inline of block.content ?? []) {
      if (!isTextRun(inline)) continue;
      for (const char of inline.text) for (const mark of inline.marks ?? []) ledger.give(char, reviewKey(mark)!);
    }
  }
  return blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block }));
}

// ---- The checks ------------------------------------------------------------------------------------

/** Problems with the review marks of a doc: attrs that aren't well-formed, or a suggestion with two authors. */
function reviewMarkProblems(doc: Doc): string[] {
  const problems: string[] = [];
  const authors = new Map<string, string>();
  for (const block of textBlocks(doc)) {
    for (const inline of block.content ?? []) {
      for (const mark of inline.marks ?? []) {
        const attrs: Attrs = mark.attrs ?? {};
        const keys = Object.keys(attrs).sort().join(",");
        if (mark.type === COMMENT_MARK) {
          if (keys !== "thread" || !isReviewId(attrs["thread"])) problems.push(`${block.id}: comment ${JSON.stringify(attrs)}`);
        } else if (mark.type === INSERTION_MARK || mark.type === DELETION_MARK) {
          const suggestion = attrs.suggestion;
          if (keys !== "author,suggestion" || !isReviewId(suggestion) || !isAuthor(attrs.author)) {
            problems.push(`${block.id}: ${mark.type} ${JSON.stringify(attrs)}`);
            continue;
          }
          const author = JSON.stringify(attrs.author);
          const known = authors.get(suggestion);
          if (known === undefined) authors.set(suggestion, author);
          else if (known !== author) problems.push(`suggestion ${suggestion} has authors ${known} and ${author}`);
        }
      }
    }
  }
  return problems;
}

/**
 * The doc without block suggestions (`Block.suggestion`): the binding doesn't store them yet (#540),
 * so each editor keeps its own and the comparisons leave them out. Text marks are compared in full.
 */
function withoutBlockSuggestions(doc: Doc): Doc {
  const strip = (block: Block): Block => {
    const { suggestion, ...rest } = block;
    void suggestion;
    return rest.children ? { ...rest, children: rest.children.map(strip) } : rest;
  };
  return { ...doc, blocks: doc.blocks.map(strip) };
}

function checkSettled(room: Room, ledger: Ledger): void {
  const expected = withoutBlockSuggestions(room.replicas[0]!.editor.doc);
  for (const replica of room.replicas) {
    expect(readDoc(replica.ydoc, schema), `r${replica.index} Y.Doc`).toEqual(expected);
    expect(withoutBlockSuggestions(replica.editor.doc), `r${replica.index} editor Doc`).toEqual(expected);
  }
  const valid = validateDoc(expected, room.replicas[0]!.editor.schema);
  expect(valid.ok ? "valid" : valid.error.message).toBe("valid");
  expect(reviewMarkProblems(expected)).toEqual([]);

  const final = scan(expected);
  for (const [char, seen] of final) {
    const restored = ledger.restored.get(char) ?? 0;
    const given = ledger.given.get(char) ?? new Set<string>();
    const name = `character U+${char.charCodeAt(0).toString(16)}`;
    expect(seen.count, `${name} is not duplicated`).toBeLessThanOrEqual(1 + restored);
    if (ledger.removed.has(char)) expect(restored, `${name} was removed and only an undo puts it back`).toBeGreaterThan(0);
    // Text an undo put back is new text: it has the marks the undoing editor knew, not a peer's concurrent ones.
    for (const key of restored > 0 ? [] : given) {
      if (!ledger.released.has(key)) expect([...seen.keys], `${name} keeps ${key}`).toContain(key);
    }
    for (const key of seen.keys) {
      if (isSuggestionKey(key) && !given.has(key)) expect(ledger.leftOut.get(key)?.has(char) ?? false, `${name} has ${key}, which was left off it`).toBe(false);
    }
  }
  for (const resolve of ledger.resolved) {
    if (resolve.isUndone) continue;
    for (const char of resolve.chars) {
      const seen = final.get(char);
      if (!seen || (ledger.restored.get(char) ?? 0) > 0) continue;
      for (const key of resolve.keys) {
        // Another editor gave it back without having seen this accept or reject, or by undoing its
        // own accept or reject of the same suggestion made at the same time as this one.
        const undidItsOwn = (replica: number): boolean =>
          ledger.resolved.some((other) => other.replica === replica && other.isUndone && other.keys[0] === resolve.keys[0] && !hasSeen(other.at, resolve.at) && !hasSeen(resolve.at, other.at));
        const isGivenBack = (ledger.givenAt.get(`${char} ${key}`) ?? []).some((at) => at.replica !== resolve.replica && (!hasSeen(at, resolve.at) || undidItsOwn(at.replica)));
        if (!isGivenBack) expect([...seen.keys], `${key} stays resolved on U+${char.charCodeAt(0).toString(16)}`).not.toContain(key);
      }
    }
  }
}

// ---- The properties ----------------------------------------------------------------------------------

type Step = { kind: "act"; replica: number; seed: number } | { kind: "deliver"; pick: number };

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("act" as const), replica: fc.nat(2), seed: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("deliver" as const), pick: fc.nat() }) },
);

type Timing = "concurrent" | "turns";

/**
 * Replays one case: `count` editors, ann and the agent start in suggestion mode, then `steps`, then
 * every update is delivered. With "turns", every update is delivered after each edit.
 */
function runRoom(profile: Profile, timing: Timing, count: number, steps: readonly Step[], finalPicks: readonly number[], idSeed: number): void {
  idPick = random(idSeed);
  const ledger = new Ledger();
  const room = new Room(count, seedOps(ledger));
  try {
    const start = scan(room.replicas[0]!.editor.doc);
    const keys = new Set([...start.values()].flatMap((seen) => [...seen.keys].filter(isSuggestionKey)));
    for (const key of keys) ledger.leftOut.set(key, new Set([...start].filter(([, seen]) => !seen.keys.has(key)).map(([char]) => char)));
    for (const replica of room.replicas) {
      if (replica.index !== 1) expect(replica.editor.run("setSuggesting", { on: true }).ok).toBe(true);
    }
    for (const s of steps) {
      if (s.kind === "deliver") {
        room.deliver(s.pick);
        continue;
      }
      const replica = room.replicas[s.replica % count]!;
      // While a peer's updates are held back, the editor and its Y.Doc can differ until the rest arrives (#117, #189).
      const isCaughtUp = !isHoldingPeerUpdates(replica) && isDeepStrictEqual(withoutBlockSuggestions(replica.editor.doc), readDoc(replica.ydoc, schema));
      act(room, replica, s.seed, profile, ledger);
      if (isCaughtUp) expect(readDoc(replica.ydoc, schema), `r${replica.index} after a local edit`).toEqual(withoutBlockSuggestions(replica.editor.doc));
      if (timing === "turns") room.settle([]);
    }
    room.settle(finalPicks);
    checkSettled(room, ledger);
  } finally {
    room.destroy();
  }
}

const cases = fc.tuple(fc.integer({ min: 2, max: 3 }), fc.array(step, { maxLength: 40 }), fc.array(fc.nat(), { maxLength: 20 }), fc.nat());

// Each case drives real editors and Yjs; 1000 runs in CI take longer than the default 15 s.
const timeout = 120_000;

describe("review marks under concurrent edits", () => {
  it("comments and suggestions converge through concurrent typing, deletion, splits, joins and undo", () => {
    assertCovering(editing, fc.property(cases, ([count, steps, finalPicks, idSeed]) => runRoom(editing, "concurrent", count, steps, finalPicks, idSeed)));
  }, timeout);

  it("concurrent accept, reject, typing and undo converge without duplicating or bringing back text", () => {
    assertCovering(resolving, fc.property(cases, ([count, steps, finalPicks, idSeed]) => runRoom(resolving, "concurrent", count, steps, finalPicks, idSeed)));
  }, timeout);

  it("taking turns, comments and suggestions stay on their text through typing, splits, joins and undo", () => {
    assertCovering(editing, fc.property(cases, ([count, steps, finalPicks, idSeed]) => runRoom(editing, "turns", count, steps, finalPicks, idSeed)));
  }, timeout);

  it("taking turns, accepted and rejected suggestions stay resolved", () => {
    assertCovering(resolving, fc.property(cases, ([count, steps, finalPicks, idSeed]) => runRoom(resolving, "turns", count, steps, finalPicks, idSeed)));
  }, timeout);

  // Recorded counterexamples of the concurrent properties from when review marks were Y.Text
  // formatting (#527). They now keep their meaning too.
  it("a peer types at the start of text being suggested for deletion: the typing doesn't join the deletion", () => {
    runRoom(editing, "concurrent", 2, [{ kind: "act", replica: 1, seed: 988667777 }, { kind: "act", replica: 0, seed: 1718689818 }], [], 0);
  });

  it("a peer types inside commented text that is being deleted: the typing keeps the comment", () => {
    runRoom(
      editing,
      "concurrent",
      2,
      [
        { kind: "act", replica: 1, seed: 921362643 },
        { kind: "act", replica: 0, seed: 1982687039 },
        { kind: "act", replica: 0, seed: 1686264771 },
      ],
      [],
      0,
    );
  });

  it("a peer types next to a suggestion that is being accepted: the text after it stays accepted", () => {
    runRoom(resolving, "concurrent", 2, [{ kind: "act", replica: 1, seed: 135803456 }, { kind: "act", replica: 0, seed: 981131727 }], [], 0);
  });

  it("two editors accept a suggestion at once, then one undoes its accept: the suggestion is back", () => {
    runRoom(resolving, "concurrent", 2, [{ kind: "act", replica: 0, seed: 26 }, { kind: "act", replica: 1, seed: 26 }, { kind: "deliver", pick: 205920987 }, { kind: "act", replica: 0, seed: 14 }], [], 0);
  });

  it("undoing an accept puts the text back without a peer's concurrent comment on it", () => {
    runRoom(
      resolving,
      "concurrent",
      2,
      [
        { kind: "act", replica: 0, seed: 1112674207 },
        { kind: "act", replica: 1, seed: 180849350 },
        { kind: "act", replica: 1, seed: 424279075 },
      ],
      [],
      0,
    );
  });
});
