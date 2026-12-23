// Undo after someone else's command, with everyone on their own copy: sync tells of a paste, a join
// or an undo by other operations than the ones that made it (#741).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, textBlocks, type Block, type Editor } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const quote = (id: string, ...children: Block[]): Block => ({ id, type: "blockquote", children });
const list = (id: string, ...texts: string[]): Block => ({ id, type: "bullet_list", children: texts.map((text, i) => ({ id: `${id}-item${i}`, type: "list_item", children: [paragraph(`${id}-line${i}`, text)] })) });
const lines = (...texts: string[]) => ({ blocks: texts.map((text, i) => paragraph(`new${i}`, text)) });

const short: Readonly<Record<string, string>> = { bullet_list: "list", list_item: "item", blockquote: "quote" };
/** The document in one line: text as it is, containers by name, `_` for an empty line. */
const shown = (blocks: readonly Block[]): string =>
  blocks.map((block) => (block.children ? `${short[block.type]}(${shown(block.children)})` : block.content ? block.content.map((inline) => ("text" in inline ? inline.text : "*")).join("") || "_" : `[${block.type}]`)).join(" ");

const [ann, ben] = [0, 1];
type Place = readonly [line: number, offset: number];

/** Two people on one document. Each edit reaches the other before the next one. */
class Session {
  private readonly people: readonly { readonly editor: Editor; readonly ydoc: Y.Doc }[];

  constructor(...blocks: Block[]) {
    const first = new Y.Doc();
    bindYDoc(first, { onRemoteTransaction: () => {} }).applyOperations(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
    this.people = ["ann", "ben"].map((id) => {
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(first));
      const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id } });
      bindEditor(ydoc, editor);
      return { editor, ydoc };
    });
  }

  get shown(): string {
    const [mine, theirs] = this.people.map(({ editor }) => shown(editor.doc.blocks));
    expect(theirs).toBe(mine);
    return mine!;
  }

  get lineLengths(): number[] {
    return [...textBlocks(this.people[0]!.editor.doc)].map((block) => block.content!.reduce((length, inline) => length + ("text" in inline ? inline.text.length : 1), 0));
  }

  /** Runs a command with a selection. False when it doesn't apply there. */
  run(who: number, command: string, args?: Readonly<Record<string, unknown>>, from: Place = [0, 0], to: Place = from): boolean {
    const { editor } = this.people[who]!;
    const blocks = [...textBlocks(editor.doc)];
    const at = ([line, offset]: Place) => ({ blockId: blocks[line]!.id, offset });
    expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: at(from), head: at(to) }, addToHistory: false }).ok).toBe(true);
    const { ok } = (editor.command as unknown as (name: string, args?: unknown) => { ok: boolean })(command, args);
    this.deliver();
    return ok;
  }

  undo(who: number): "done" | "refused" | "nothing" {
    const result = this.people[who]!.editor.command("undo");
    this.deliver();
    if (result.ok) return "done";
    if (result.error.code === "nothing_to_undo") return "nothing";
    expect(result.error.code).toBe("undo_conflict");
    return "refused";
  }

  private deliver(): void {
    for (const from of this.people) for (const to of this.people) if (from !== to) Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)));
  }
}

describe("undo after someone else's command", () => {
  it.each([
    { what: "two lines", blocks: lines("AA", "BB").blocks, left: "one heAA BBllo bye" },
    { what: "three lines", blocks: lines("AA", "BB", "CC").blocks, left: "one heAA BB CCllo bye" },
    { what: "a line and a quote", blocks: [paragraph("x", "AA"), quote("q", paragraph("y", "BB"))], left: "one heAA quote(BB) llo bye" },
  ])("puts a deleted line back below $what someone pasted into the line above", ({ blocks, left }) => {
    const session = new Session(paragraph("a", "one"), paragraph("b", "hello"), paragraph("c", "bye"));
    session.run(ann, "deleteBackward", undefined, [1, 5], [2, 3]);
    session.run(ben, "insertContent", { blocks }, [1, 2]);
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe(left);
  });

  it.each([
    { what: "a quote", command: "toggleContainer", args: { type: "blockquote" }, left: "heAA quote(BBllo) bye" },
    { what: "a list", command: "toggleList", args: { type: "bullet_list" }, left: "heAA list(item(BBllo)) bye" },
  ])("puts a deleted line back below a paste whose last line they put in $what", ({ command, args, left }) => {
    const session = new Session(paragraph("a", "hello"), paragraph("b", "bye"));
    session.run(ann, "deleteBackward", undefined, [0, 5], [1, 3]);
    session.run(ben, "insertContent", lines("AA", "BB"), [0, 2]);
    session.run(ben, command, args, [1, 0]);
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe(left);
  });

  it("removes all of a paste after someone pressed Enter in it and took that back", () => {
    const session = new Session(paragraph("a", "hello"));
    session.run(ann, "insertContent", lines("AA", "BB", "CC"), [0, 2]);
    session.run(ben, "splitBlock", undefined, [1, 1]);
    session.undo(ben);
    expect(session.shown).toBe("heAA BB CCllo");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("hello");
  });

  it("removes all of a paste after someone pasted into it and took that back", () => {
    const session = new Session(paragraph("a", "hello"));
    session.run(ann, "insertContent", lines("AA", "BB"), [0, 5]);
    session.run(ben, "insertContent", lines("XX", "YY"), [1, 0]);
    session.undo(ben);
    expect(session.shown).toBe("helloAA BB");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("hello");
  });

  it.each([
    { what: "part of its last line", from: [2, 0], to: [2, 1], text: "X" },
    { what: "its last line and some of the next", from: [2, 0], to: [3, 1], text: "X" },
    { what: "its last line, joining the next one", from: [2, 0], to: [3, 0], text: undefined },
  ] as const)("removes all of a paste after someone replaced $what and took that back", ({ from, to, text }) => {
    const session = new Session(paragraph("a", "one"), paragraph("b", "two"), paragraph("c", "89"));
    session.run(ann, "insertContent", lines("AA", "BC"), [1, 3]);
    session.run(ben, text ? "insertText" : "deleteBackward", text ? { text } : undefined, from, to);
    session.undo(ben);
    expect(session.shown).toBe("one twoAA BC 89");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("one two 89");
  });

  it.each([
    { what: "a quote", block: quote("q", paragraph("y", "BB")), left: "0123 4AA quote(BB567) 89" },
    { what: "a list", block: list("l", "BB"), left: "0123 4AA list(item(BB567)) 89" },
  ])("never takes the rest of a line along that someone joined to $what pasted into it (#826)", ({ block, left }) => {
    const session = new Session(paragraph("a", "0123"), paragraph("b", "4567"), paragraph("c", "89"));
    session.run(ann, "insertContent", { blocks: [paragraph("x", "AA"), block] }, [1, 1]);
    session.run(ben, "deleteBackward", undefined, [3, 0]);
    session.run(ben, "deleteBackward", undefined, [0, 0], [3, 0]);
    session.undo(ben);
    expect(session.shown).toBe(left);
    // Nothing tells where in its old line the rest would go back.
    expect(session.undo(ann)).toBe("refused");
    expect(session.shown).toBe(left);
  });

  describe("a paste of ordinary words", () => {
    const start = () => {
      const session = new Session(paragraph("a", "Plans for today"), paragraph("b", "Write the report"));
      session.run(ann, "insertContent", lines("Buy some milk", "Call the bank"), [0, 15]);
      expect(session.shown).toBe("Plans for todayBuy some milk Call the bank Write the report");
      return session;
    };

    it("goes completely after someone pasted into it and took that back", () => {
      const session = start();
      session.run(ben, "insertContent", lines("Send the notes", "Book a room"), [1, 0]);
      session.undo(ben);
      expect(session.undo(ann)).toBe("done");
      expect(session.shown).toBe("Plans for today Write the report");
    });

    it("goes completely after someone typed over a line of it and took that back", () => {
      const session = start();
      session.run(ben, "insertText", { text: "note" }, [1, 0], [1, 13]);
      session.undo(ben);
      expect(session.undo(ann)).toBe("done");
      expect(session.shown).toBe("Plans for today Write the report");
    });

    it("goes, but not what someone typed in it, after they pressed Enter there and took that back", () => {
      const session = start();
      session.run(ben, "insertText", { text: "fresh " }, [0, 15]);
      session.run(ben, "splitBlock", undefined, [1, 5]);
      session.undo(ben);
      expect(session.undo(ann)).toBe("done");
      expect(session.shown).toBe("Plans for todayfresh  Write the report");
    });

    it("goes completely after someone typed in another line, pressed Enter in it and took that back", () => {
      const session = start();
      session.run(ben, "insertText", { text: " and send it" }, [2, 16]);
      session.run(ben, "splitBlock", undefined, [1, 5]);
      session.undo(ben);
      expect(session.undo(ann)).toBe("done");
      expect(session.shown).toBe("Plans for today Write the report and send it");
    });

    it("leaves what someone typed over a line of it, though it has the same letters", () => {
      const session = start();
      session.run(ben, "insertText", { text: "Call the tank" }, [1, 0], [1, 13]);
      expect(session.undo(ann)).toBe("done");
      expect(session.shown).toBe("Plans for today Call the tank Write the report");
    });
  });

  it("removes all of a paste after someone joined two other lines, pasted into it and took that back", () => {
    const session = new Session(paragraph("a", "0123"), paragraph("b", "45"), paragraph("c", "89"));
    session.run(ann, "insertContent", lines("AA", "BB"), [2, 2]);
    session.run(ben, "deleteBackward", undefined, [1, 0]);
    session.run(ben, "insertContent", { blocks: [paragraph("x", "CC"), quote("q", paragraph("y", "DD"))] }, [2, 0]);
    session.undo(ben);
    expect(session.shown).toBe("012345 89AA BB");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("012345 89");
  });

  describe("a paste whose lines someone joins", () => {
    const pastes = [
      { what: "letters of its own", words: ["AA", "BB"], next: "dd" },
      { what: "the letters of the lines around it", words: ["89", "45"], next: "45" },
    ];
    const cases: readonly { what: string; change: (session: Session) => void; left: (next: string) => string }[] = [
      {
        what: "its last line joined to the one above, then two other lines",
        change: (session) => {
          session.run(ben, "deleteBackward", undefined, [3, 0]);
          session.run(ben, "deleteBackward", undefined, [1, 0]);
        },
        left: (next) => `012345 89 ${next}`,
      },
      {
        what: "the line below joined to its last line, then two other lines",
        change: (session) => {
          session.run(ben, "deleteBackward", undefined, [4, 0]);
          session.run(ben, "deleteBackward", undefined, [1, 0]);
        },
        left: (next) => `012345 89 ${next}`,
      },
      {
        what: "the line below joined to its last line and parted again further on",
        change: (session) => {
          session.run(ben, "deleteBackward", undefined, [4, 0]);
          session.run(ben, "splitBlock", undefined, [3, 3]);
        },
        left: (next) => `0123 45 89 ${next[0]} ${next[1]}`,
      },
      {
        what: "its last line joined to the one above and parted again further back",
        change: (session) => {
          session.run(ben, "deleteBackward", undefined, [3, 0]);
          session.run(ben, "splitBlock", undefined, [2, 3]);
        },
        // The line someone made with Enter is theirs, so it stays.
        left: (next) => `0123 45 89 _ ${next}`,
      },
      {
        what: "a deletion across two of its lines, taken back",
        change: (session) => {
          session.run(ben, "deleteBackward", undefined, [2, 1], [3, 1]);
          session.undo(ben);
        },
        left: (next) => `0123 45 89 ${next}`,
      },
    ];
    it.each(pastes.flatMap((paste) => cases.map((each) => ({ ...each, ...paste, what: `${each.what} (${paste.what})` }))))("goes completely, and nothing else does: $what", ({ words, next, change, left }) => {
      const session = new Session(paragraph("a", "0123"), paragraph("b", "45"), paragraph("c", "89"), paragraph("d", next));
      session.run(ann, "insertContent", lines(...words), [2, 2]);
      change(session);
      expect(session.undo(ann)).toBe("done");
      expect(session.shown).toBe(left(next));
    });

    it("leaves the same letters that someone typed where the lines met", () => {
      const session = new Session(paragraph("a", "0123"), paragraph("b", "45"), paragraph("c", "89"), paragraph("d", "45"));
      session.run(ann, "insertContent", lines("89", "45"), [2, 2]);
      session.run(ben, "deleteBackward", undefined, [4, 0]);
      session.run(ben, "insertText", { text: "45" }, [3, 2]);
      session.run(ben, "deleteBackward", undefined, [1, 0]);
      expect(session.shown).toBe("012345 8989 454545");
      expect(session.undo(ann)).toBe("done");
      expect(session.shown).toBe("012345 89 4545");
    });
  });

  it("removes all of a paste after someone typed over parts of two of its lines and took that back", () => {
    const session = new Session(paragraph("a", "0123"), paragraph("b", "4567"));
    session.run(ann, "insertContent", { blocks: [list("l", "milk and tea", "the bank")] }, [0, 4]);
    // "note" and "the" end in the same letter.
    session.run(ben, "insertText", { text: "note" }, [1, 0], [2, 3]);
    session.undo(ben);
    expect(session.shown).toBe("0123 list(item(milk and tea) item(the bank)) 4567");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("0123 4567");
  });

  it("removes a pasted list after someone joined two of its items and took that back", () => {
    const session = new Session(paragraph("a", "one"));
    session.run(ann, "insertContent", { blocks: [list("l", "AA", "BC")] }, [0, 3]);
    session.run(ben, "deleteBackward", undefined, [1, 0], [2, 0]);
    session.undo(ben);
    expect(session.shown).toBe("one list(item(AA) item(BC))");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("one");
  });

  it("puts the rest of a line back once after someone joined two lines of the paste", () => {
    const session = new Session(paragraph("a", "hello"));
    session.run(ann, "insertContent", lines("AA", "BB", "CC"), [0, 0]);
    session.run(ben, "deleteBackward", undefined, [2, 0]);
    expect(session.shown).toBe("AA BBCChello");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("hello");
  });

  it("keeps a word someone typed over one of the paste, even with the same letters", () => {
    const session = new Session(paragraph("a", "hello"));
    session.run(ann, "insertContent", lines("AA", "teh"), [0, 5]);
    session.run(ben, "insertText", { text: "het" }, [1, 0], [1, 3]);
    session.undo(ann);
    expect(session.shown).toContain("het");
  });
});

const commands = ["deleteBackward", "insertText", "splitBlock", "insertContent", "toggleList", "toggleContainer", "outdent"] as const;
const starts = [
  () => [paragraph("a", "0123"), paragraph("b", "4567"), paragraph("c", "89")],
  () => [list("list", "0123", "4567"), paragraph("c", "89")],
  () => [quote("quote", paragraph("a", "0123"), paragraph("b", "4567")), paragraph("c", "89")],
];
const step = fc.record({ command: fc.constantFrom(...commands), line: fc.nat(20), offset: fc.nat(20), lines: fc.nat(2), end: fc.nat(20), kind: fc.nat(3) });
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;
const keepsText: ReadonlySet<string> = new Set(["splitBlock", "toggleList", "toggleContainer", "outdent"]);

/** Runs a random command that puts in only these texts. */
function runStep(session: Session, who: number, { command, line, offset, lines: count, end, kind }: Step, [text, next = text]: readonly string[]): boolean {
  const lengths = session.lineLengths;
  const from = line % lengths.length;
  const to = Math.min(from + count, lengths.length - 1);
  const pasted = [lines(text!, next!).blocks, [paragraph("x", text!), quote("q", paragraph("y", next!))], [list("l", text!, next!)], [paragraph("x", text!)]][kind]!;
  const args: Partial<Record<(typeof commands)[number], Record<string, unknown>>> = { insertText: { text: text! }, insertContent: { blocks: pasted }, toggleList: { type: "bullet_list" }, toggleContainer: { type: "blockquote" } };
  const isCaret = command === "splitBlock" || command === "insertContent";
  return session.run(who, command, args[command], [from, offset % (lengths[from]! + 1)], isCaret ? undefined : [to, end % (lengths[to]! + 1)]);
}

it("keeps what was there and what someone else did when a command is undone after theirs, or changes nothing (property)", () => {
  fc.assert(
    fc.property(fc.constantFrom(...starts), step, step, fc.boolean(), (blocks, first, second, isTakenBack) => {
      const session = new Session(...blocks());
      if (!runStep(session, ann, first, ["A"])) return;
      runStep(session, ben, second, ["B"]);
      if (isTakenBack) session.undo(ben);
      const before = session.shown;
      const digits = () => session.shown.replace(/\D/g, "");
      const theirs = () => session.shown.replace(/[^B]/g, "");
      const [text, their] = [digits(), theirs()];
      if (session.undo(ann) !== "done") return void expect(session.shown).toBe(before);
      expect(theirs()).toBe(their);
      for (const letter of text) expect(digits()).toContain(letter);
      // A paste moves the rest of its line, and a change that takes some of that out can bring it
      // back twice (#811). Removed text can come back on the wrong side of a neighbour (#682).
      if (first.command !== "insertContent") expect(digits()).toHaveLength(new Set(digits()).size);
      if (keepsText.has(first.command)) expect(digits()).toBe([...digits()].sort().join(""));
    }),
    { numRuns: propertyRuns() },
  );
}, 120_000);

/** Ordinary words: people's texts share letters, and undo may not go by those. */
const annsWords = ["milk and tea", "the bank"];
const bensWords = ["note", "a book at ten"];

it("removes all of a paste after someone changed its later lines and took that back, or changes nothing (property)", () => {
  fc.assert(
    fc.property(fc.constantFrom(...starts), step, step, (blocks, paste, change) => {
      const session = new Session(...blocks());
      const start = session.shown;
      const line = paste.line % session.lineLengths.length;
      // At the end of a line: the rest of a line that a paste moves down can stay there (#816).
      if (!runStep(session, ann, { ...paste, command: "insertContent", line, offset: session.lineLengths[line]! }, annsWords)) return;
      const pasted = session.shown;
      const below = session.lineLengths.length - line - 1;
      if (below === 0) return;
      const changed = line + 1 + (change.line % below);
      // Backspace at the start of a line only joins it to the one above: then that line can stay too (#816).
      if (change.command === "deleteBackward" && change.offset % (session.lineLengths[changed]! + 1) === 0) return;
      if (!runStep(session, ben, { ...change, line: changed }, bensWords)) return;
      session.undo(ben);
      // What someone's own undo doesn't bring back isn't about this one.
      if (session.shown !== pasted) return;
      const outcome = session.undo(ann);
      expect(session.shown).toBe(outcome === "done" ? start : pasted);
    }),
    { numRuns: propertyRuns() },
  );
}, 120_000);
