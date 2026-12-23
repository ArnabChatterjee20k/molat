// Two editors on one Y.Doc. When a listener in one answers a peer's change with more edits, Yjs tells the other about each
// change only after all of them were made (#781). Both still show what is shared, and so does the peer.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import fc from "fast-check";
import { contentText, createEditor, textBlocks, type Block, type Editor, type Operation } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });

interface Edit {
  readonly command: string;
  readonly args?: Record<string, unknown>;
  readonly line: number;
  readonly offset: number;
}

/** A peer, and two editors on one Y.Doc of their own. `hears` runs each time an editor hears of a change by someone else. */
function open(blocks: readonly Block[], hears: (editor: Editor, index: 0 | 1) => void) {
  const [peerDoc, shared] = [new Y.Doc(), new Y.Doc()];
  peerDoc.clientID = 1;
  shared.clientID = 2;
  const seeding = bindYDoc(peerDoc, { onRemoteTransaction: () => {} });
  seeding.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
  seeding.destroy();
  Y.applyUpdate(shared, Y.encodeStateAsUpdate(peerDoc), "sync");
  const peer = createEditor({ doc: readDoc(peerDoc), actor: { kind: "user", id: "peer" } });
  bindEditor(peerDoc, peer, { canWrite: true });
  const editors = ([0, 1] as const).map((index) => {
    const editor = createEditor({ doc: readDoc(shared), actor: { kind: "user", id: `u${index}` } });
    bindEditor(shared, editor, { canWrite: true });
    editor.subscribe(({ isRemote }) => void (isRemote && hears(editor, index)));
    return editor;
  }) as [Editor, Editor];
  const waiting: Uint8Array[] = [];
  peerDoc.on("update", (update: Uint8Array, origin: unknown) => void (origin !== "sync" && waiting.push(update)));
  shared.on("update", (update: Uint8Array, origin: unknown) => void (origin !== "sync" && Y.applyUpdate(peerDoc, update, "sync")));
  /** Brings the peer's changes to the two editors; what they answer goes back at once. */
  const deliver = () => {
    // The peer's client can put something right in answer, which goes to the two as well.
    for (let rounds = 0; waiting.length > 0; rounds++) {
      expect(rounds, "the two sides keep answering each other").toBeLessThan(20);
      for (const update of waiting.splice(0)) Y.applyUpdate(shared, update, "sync");
    }
  };
  const expectSame = () => {
    editors.forEach((editor, i) => expect(editor.doc, `editor ${i}`).toEqual(readDoc(shared)));
    expect(peer.doc, "the peer's editor").toEqual(readDoc(peerDoc));
    expect(readDoc(peerDoc)).toEqual(readDoc(shared));
  };
  return { peer, editors, shared, deliver, expectSame };
}

function make(editor: Editor, { command, args, line, offset }: Edit): void {
  const lines = [...textBlocks(editor.doc)];
  const block = lines[line % lines.length];
  if (block === undefined) return;
  const point = { blockId: block.id, offset: offset % (contentText(block.content!).length + 1) };
  if (editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point } }).ok) editor.run(command, args);
}

const texts = (editor: Editor): string[] => [...textBlocks(editor.doc)].map((block) => contentText(block.content!));

describe("a listener answers someone else's change with more than one edit", () => {
  for (const replying of [0, 1] as const) {
    const who = replying === 0 ? "first" : "second";

    it(`both editors on the Y.Doc show each letter once, when the ${who} one's listener types`, () => {
      const letters = ["P", "Q", "R"];
      const { peer, editors, deliver, expectSame } = open([p("a", "one")], (editor, index) => {
        if (index === replying) for (const text of letters.splice(0)) make(editor, { command: "insertText", args: { text }, line: 0, offset: 0 });
      });
      make(peer, { command: "insertText", args: { text: "x" }, line: 0, offset: 0 });
      deliver();
      expect(texts(editors[1])).toEqual(["RQPxone"]);
      expectSame();
    });

    it(`both show the same after it adds, joins and removes text and blocks, when the ${who} one's listener does`, () => {
      const answers: Edit[] = [
        { command: "splitBlock", line: 0, offset: 1 },
        { command: "insertText", args: { text: "P" }, line: 1, offset: 0 },
        { command: "toggleList", args: { type: "bullet_list" }, line: 1, offset: 0 },
        { command: "deleteBackward", line: 2, offset: 0 },
        { command: "deleteBackward", line: 0, offset: 1 },
      ];
      const { peer, editors, deliver, expectSame } = open([p("a", "one"), p("b", "two")], (editor, index) => {
        if (index === replying) for (const answer of answers.splice(0)) make(editor, answer);
      });
      make(peer, { command: "insertText", args: { text: "x" }, line: 1, offset: 0 });
      deliver();
      expect(texts(editors[1]).join("")).toBe("Pnextwo");
      expectSame();
    });
  }

  it("both leave out a letter one of them deletes beside one the other deleted before", () => {
    const answers: Edit[][] = [
      [{ command: "insertText", args: { text: "ab" }, line: 0, offset: 1 }, { command: "deleteBackward", line: 0, offset: 2 }],
      [{ command: "deleteForward", line: 0, offset: 1 }],
    ];
    const { peer, editors, deliver, expectSame } = open([p("a", "one")], (editor) => {
      for (const answer of answers.shift() ?? []) make(editor, answer);
    });
    make(peer, { command: "insertText", args: { text: "xy" }, line: 0, offset: 0 });
    deliver();
    expect(texts(editors[0])).toEqual(["xyone"]);
    expectSame();
  });

  it("both hear once of an app's own changes to the Y.Doc, when it makes several in answer to one", () => {
    const { peer, editors, shared, deliver, expectSame } = open([p("a", "one")], () => {});
    let isAnswered = false;
    shared.on("afterTransaction", () => {
      if (isAnswered) return;
      isAnswered = true;
      const text = [...shared.getMap("texts").values()][0] as Y.Text;
      for (const letter of ["P", "Q"]) shared.transact(() => text.insert(1, letter));
    });
    make(peer, { command: "insertText", args: { text: "x" }, line: 0, offset: 0 });
    deliver();
    expect(texts(editors[0])).toEqual(["QPxone"]);
    expectSame();
  });

  it("both write in the right place after an app's answers put something in the text that isn't shown", () => {
    const { peer, editors, shared, deliver, expectSame } = open([p("a", "one")], () => {});
    let isAnswered = false;
    shared.on("afterTransaction", () => {
      if (isAnswered) return;
      isAnswered = true;
      const text = [...shared.getMap("texts").values()][0] as Y.Text;
      // After the block's boundary. A number as an embed counts in Yjs's places, but nothing shows it.
      shared.transact(() => text.insertEmbed(1, 5 as never));
      shared.transact(() => text.insert(1, "P"));
    });
    make(peer, { command: "insertText", args: { text: "x" }, line: 0, offset: 0 });
    deliver();
    expect(texts(editors[0])).toEqual(["Pxone"]);
    make(editors[1], { command: "insertText", args: { text: "Q" }, line: 0, offset: 3 });
    make(editors[0], { command: "deleteBackward", line: 0, offset: 2 });
    deliver();
    expect(texts(editors[1])).toEqual(["PoQne"]);
    expectSame();
  });

  const edits = fc.constantFrom<[string, Record<string, unknown>?]>(
    ["insertText", { text: "ab" }],
    ["insertText", { text: "c" }],
    ["insertText", { text: "\u{1f600}" }],
    ["splitBlock"],
    ["deleteBackward"],
    ["deleteForward"],
    ["toggleList", { type: "bullet_list" }],
    ["toggleContainer", { type: "blockquote" }],
    ["setBlockType", { type: "heading", attrs: { level: 1 } }],
    ["insertTable", { rows: 1, columns: 2 }],
    ["undo"],
  );
  const editArb = fc.record({ edit: edits, line: fc.nat(8), offset: fc.nat(6) }).map(({ edit: [command, args], line, offset }): Edit => ({ command, line, offset, ...(args && { args }) }));

  it("both show what is shared, whatever is edited in answer, also in answer to an answer (property)", () => {
    fc.assert(
      fc.property(fc.array(editArb, { minLength: 1, maxLength: 3 }), fc.array(fc.array(editArb, { maxLength: 4 }), { maxLength: 6 }), fc.tuple(fc.boolean(), fc.boolean()), (byPeer, answers, suggesting) => {
        const left = [...answers];
        const { peer, editors, deliver, expectSame } = open([p("a", "one"), p("b", "two"), { id: "q", type: "blockquote", children: [p("c", "three")] }], (editor) => {
          for (const edit of left.shift() ?? []) make(editor, edit);
        });
        suggesting.forEach((on, i) => editors[i]!.run("setSuggesting", { on }));
        for (const edit of byPeer) make(peer, edit);
        deliver();
        expectSame();
      }),
      { numRuns: propertyRuns() },
    );
  });
});
