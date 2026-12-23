// What an open editor takes from a peer's change is what the shared text shows, whatever kinds of item it holds.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import fc from "fast-check";
import { createEditor, type Operation } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { ReviewIndex, readContent } from "../src/review-records.ts";
import { deltaOf } from "../src/text-delta.ts";

type Content = Y.Item["content"];

/** Every kind of content a Yjs item can have. */
const kinds: Record<string, () => Content> = {
  "ContentAny null": () => new Y.ContentAny([null]),
  "ContentAny values": () => new Y.ContentAny(["hey", null, 1, { a: 1 }, [2]]),
  "ContentAny like a boundary": () => new Y.ContentAny([{ block: "z", boundary: "z" }, { end: true }]),
  "ContentJSON null": () => new Y.ContentJSON([null]),
  "ContentJSON values": () => new Y.ContentJSON(["hey", undefined, { a: 1 }]),
  ContentBinary: () => new Y.ContentBinary(new Uint8Array([1, 2])),
  ContentDoc: () => new Y.ContentDoc(new Y.Doc()),
  ContentDeleted: () => new Y.ContentDeleted(3),
  ContentString: () => new Y.ContentString("xyz"),
  ContentEmbed: () => new Y.ContentEmbed({ type: "mention", attrs: { id: "m" } }),
  "ContentEmbed null": () => new Y.ContentEmbed(null as unknown as object),
  "ContentEmbed string": () => new Y.ContentEmbed("plain" as unknown as object),
  "ContentEmbed number": () => new Y.ContentEmbed(1 as unknown as object),
  "ContentType map": () => new Y.ContentType(new Y.Map()),
  "ContentType text": () => new Y.ContentType(new Y.Text("inner")),
  ContentFormat: () => new Y.ContentFormat("bold", true as unknown as object),
};

/** Puts an item before the one at Yjs index `at`, as a peer's own code could. */
function put(text: Y.Text, at: number, content: Content): void {
  const doc = text.doc!;
  doc.transact((transaction) => {
    let left: Y.Item | null = null;
    let right = text._start;
    for (let rest = at; right !== null && rest > 0; right = right.right) {
      if (right.countable && !right.deleted) {
        if (rest < right.length) Y.getItemCleanStart(transaction, Y.createID(right.id.client, right.id.clock + rest));
        rest -= right.length;
      }
      left = right;
    }
    new Y.Item(Y.createID(doc.clientID, Y.getState(doc.store, doc.clientID)), left, left?.lastId ?? null, right, right?.id ?? null, text, null, content).integrate(transaction, 0);
  });
}

describe("one update that puts an item in a shared text", () => {
  // The text is: boundary, "hello", end marker. Each case edits around where the item goes, at 3.
  const places: Record<string, (text: Y.Text, item: () => Content) => void> = {
    "on its own": (text, item) => put(text, 3, item()),
    "next to new text": (text, item) => { text.insert(3, "Q", {}); put(text, 3, item()); put(text, 3, new Y.ContentString("R")); },
    "next to an embed": (text, item) => { text.insertEmbed(3, { type: "mention", attrs: { id: "e" } }, {}); put(text, 3, item()); },
    "next to text deleted before": (text, item) => { text.delete(2, 2); put(text, 2, item()); },
    "inside text added and deleted at once": (text, item) => { text.insert(3, "abcd", {}); text.delete(3, 2); put(text, 3, item()); text.delete(2, 1); },
    "at the start of the text": (text, item) => put(text, 0, item()),
    "at the end of the text": (text, item) => put(text, text.length, item()),
    twice: (text, item) => { put(text, 3, item()); put(text, 2, item()); },
  };

  it.each(Object.keys(kinds).flatMap((kind) => Object.keys(places).map((where) => [kind, where] as const)))("%s, %s: the open editor shows what a fresh load does", (kind, where) => {
    const peer = new Y.Doc();
    const writer = bindYDoc(peer, { onRemoteTransaction: () => {} });
    writer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "a", type: "paragraph", content: [{ text: "hello" }] } }]);
    writer.destroy();
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peer));
    const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: "u" } });
    bindEditor(ydoc, editor);
    peer.on("update", (update: Uint8Array) => Y.applyUpdate(ydoc, update));
    const text = [...peer.getMap("texts").values()][0] as Y.Text;
    const isSame = (): void => {
      const fresh = new Y.Doc();
      Y.applyUpdate(fresh, Y.encodeStateAsUpdate(peer));
      expect(editor.doc).toEqual(readDoc(ydoc));
      expect(editor.doc).toEqual(readDoc(fresh));
    };
    peer.transact(() => places[where]!(text, kinds[kind]!));
    isSame();
    text.insert(3, "Z", {});
    isSame();
    text.delete(1, 4);
    isSame();
    // Then someone edits in the open editor.
    const length = editor.doc.blocks[0]!.content!.reduce((size, inline) => size + ("text" in inline ? (inline.text as string).length : 1), 0);
    const edits: Operation[] = [
      { type: "insert_inline", blockId: "a", offset: length, inlines: [{ text: "typed" }] },
      { type: "insert_inline", blockId: "a", offset: 1, inlines: [{ text: "bold", marks: [{ type: "bold" }] }] },
      { type: "add_mark", blockId: "a", from: 0, to: length, mark: { type: "comment", attrs: { thread: "t" } } },
      { type: "add_mark", blockId: "a", from: 0, to: 3, mark: { type: "italic" } },
      { type: "remove_inline", blockId: "a", offset: 1, length: 2 },
      { type: "split_block", blockId: "a", offset: 1, newBlockId: "b" },
      { type: "merge_block", blockId: "b", intoBlockId: "a" },
    ];
    for (const op of edits) {
      expect(editor.apply({ ops: [op], actor: editor.actor })).toMatchObject({ ok: true });
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
      isSame();
    }
  });
});

it("applied to what the text showed, gives what it shows now (property)", () => {
  type Cell = readonly [unknown, unknown];
  const cells = (parts: readonly { readonly insert: unknown; readonly attributes?: object | undefined }[]): Cell[] =>
    parts.flatMap(({ insert, attributes = {} }) => (typeof insert === "string" ? insert.split("") : [insert]).map((value): Cell => [value, attributes]));
  const step = fc.record({ kind: fc.constantFrom(...Object.keys(kinds), "delete", "delete", "format", "format"), at: fc.nat(), length: fc.integer({ min: 1, max: 5 }), value: fc.constantFrom(true, null, "x") });
  fc.assert(
    fc.property(fc.array(fc.array(step, { minLength: 1, maxLength: 5 }), { maxLength: 6 }), (updates) => {
      const [peer, mine] = [new Y.Doc(), new Y.Doc()];
      const [theirs, text] = [peer, mine].map((doc) => doc.getMap("texts")) as [Y.Map<Y.Text>, Y.Map<Y.Text>];
      theirs.set("t", new Y.Text("hello"));
      Y.applyUpdate(mine, Y.encodeStateAsUpdate(peer));
      const read = (): Cell[] => cells(readContent(text.get("t")!, ReviewIndex.none));
      let shown = read();
      text.get("t")!.observe((event) => {
        const now: Cell[] = [];
        let at = 0;
        for (const op of deltaOf(event)) {
          if ("insert" in op) now.push(...cells([op]));
          else if ("delete" in op) at += op.delete;
          else {
            for (const [value, attributes] of shown.slice(at, at + op.retain)) now.push([value, Object.fromEntries(Object.entries({ ...(attributes as object), ...op.attributes }).filter(([, v]) => v !== null))]);
            at += op.retain;
          }
        }
        shown = [...now, ...shown.slice(at)];
      });
      peer.on("update", (update: Uint8Array) => Y.applyUpdate(mine, update));
      for (const steps of updates) {
        peer.transact(() => {
          for (const { kind, at: pick, length, value } of steps) {
            const target = theirs.get("t")!;
            const at = pick % (target.length + 1);
            const size = Math.min(length, target.length - at);
            if (kind === "delete") target.delete(at, size);
            else if (kind === "format") target.format(at, size, { bold: value });
            else put(target, at, kinds[kind]!());
          }
        });
        expect(shown).toEqual(read());
      }
    }),
    { numRuns: propertyRuns() },
  );
});
