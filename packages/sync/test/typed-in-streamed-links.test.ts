// Someone is in a line of an agent's answer when the address of its reference link or image arrives (#1307).
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { contentText, createEditor, findBlock, textBlocks, validateDoc, type Actor, type Block, type Editor } from "@molat/engine";
import { startStreamSession, type StreamSession } from "@molat/format";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

const agent: Actor = { kind: "agent", id: "writer" };
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const modes = { "the agent's own": { actor: agent }, suggested: { asSuggestion: { author: agent } }, "the person's own": {} } as const;
const peer = Symbol("peer");
const address = "https://example.com/a";
const definition = `[1]: ${address}\n\n`;

/** Ana has an answer written, and Ben has it too. `isBenFirst` gives Ben the lower client id, which decides ties. */
class Pair {
  readonly ydocs: readonly [Y.Doc, Y.Doc];
  readonly ana: Editor;
  readonly ben: Editor;
  readonly session: StreamSession;

  constructor(mode: keyof typeof modes, markdown: string, isBenFirst: boolean) {
    const copy = (clientID: number): Y.Doc => Object.assign(new Y.Doc(), { clientID });
    this.ydocs = isBenFirst ? [copy(2), copy(1)] : [copy(1), copy(2)];
    const seeding = bindYDoc(this.ydocs[0], { onRemoteTransaction: () => {} });
    seeding.applyOperations([paragraph("title", "Title"), paragraph("notes", "Notes")].map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
    seeding.destroy();
    this.sync();
    const [ana, ben] = this.ydocs.map((ydoc, i) => {
      const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: `u${i}` } });
      bindEditor(ydoc, editor, { canWrite: true });
      return editor;
    });
    this.ana = ana!;
    this.ben = ben!;
    const started = startStreamSession({ controller: this.ana, schema: this.ana.schema.spec, at: { after: "title" }, ...modes[mode] });
    if (!started.ok) throw new Error(started.error.message);
    this.session = started.value;
    expect(this.session.push(markdown).ok).toBe(true);
    this.sync();
  }

  sync(isBenFirst = false): void {
    const order = isBenFirst ? ([[1, 0], [0, 1]] as const) : ([[0, 1], [1, 0]] as const);
    for (let round = 0; round < 4; round++) {
      for (const [from, to] of order) Y.applyUpdate(this.ydocs[to], Y.encodeStateAsUpdate(this.ydocs[from], Y.encodeStateVector(this.ydocs[to])), peer);
    }
  }

  /** The lines between the title and the notes, once both are up to date with the same valid document. */
  lines(isBenFirst = false): string[] {
    this.sync(isBenFirst);
    expect(this.ana.doc).toEqual(this.ben.doc);
    expect(validateDoc(this.ana.doc, this.ana.schema).ok).toBe(true);
    return [...textBlocks(this.ana.doc)].slice(1, -1).map((block) => contentText(block.content!));
  }
}

const lineWith = (editor: Editor, text: string): Block => [...textBlocks(editor.doc)].find((block) => contentText(block.content!).includes(text))!;

function select(editor: Editor, blockId: string, from: number, to = from): void {
  expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } } }).ok).toBe(true);
}

/** Types at the end of the line with `text`. */
function typeAfter(editor: Editor, text: string, words: string): void {
  const block = lineWith(editor, text);
  select(editor, block.id, contentText(block.content!).length);
  expect(editor.run("insertText", { text: words }).ok).toBe(true);
}

const imagesIn = (blocks: readonly Block[]): unknown[] => blocks.flatMap((block) => (block.type === "image" ? [block.attrs?.src] : imagesIn(block.children ?? [])));
/** The words with a mark of this type. */
const marked = (editor: Editor, type: string): string => [...textBlocks(editor.doc)].flatMap((block) => block.content!.flatMap((inline) => ("text" in inline && inline.marks?.some((mark) => mark.type === type) ? [inline.text] : []))).join("|");

const ways = Object.keys(modes).flatMap((mode) => [true, false].map((isBenFirst) => [mode as keyof typeof modes, isBenFirst] as const));

describe.each(ways)("an address that arrives in an answer that is %s (Ben first: %s)", (mode, isBenFirst) => {
  const written = (markdown: string) => new Pair(mode, markdown, isBenFirst);

  it.each([
    ["a line with a reference image", "Before.\n\nLook at ![pic][1] in this line.\n\n", "this line"],
    ["a list item with a reference image", "Before.\n\n- Look at ![pic][1] in this line.\n- two\n\nAfter\n\n", "this line"],
  ])("keeps the caret of someone at the end of %s, and the block of its first words", (_name, markdown, text) => {
    const pair = written(markdown);
    const { id, content } = lineWith(pair.ben, text);
    select(pair.ben, id, contentText(content!).length);
    expect(pair.session.push(definition).ok).toBe(true);
    pair.lines(isBenFirst);
    expect(imagesIn(pair.ben.doc.blocks)).toEqual([address]);
    expect(contentText(findBlock(pair.ben.doc, id)!.content!)).toBe("Look at");
    const last = lineWith(pair.ben, text);
    expect(pair.ben.selection).toMatchObject({ kind: "text", head: { blockId: last.id, offset: contentText(last.content!).length } });
  });

  it("keeps the line of the person at the editor when it has nothing but an image", () => {
    const pair = written("Before.\n\n![alone][1]\n\n");
    const { id } = lineWith(pair.ana, "alone");
    select(pair.ana, id, 3);
    expect(pair.session.push(definition).ok).toBe(true);
    expect(pair.lines(isBenFirst)).toEqual(["Before.", ""]);
    expect(pair.ana.run("insertText", { text: "ANA" }).ok).toBe(true);
    expect(pair.lines(isBenFirst)).toEqual(["Before.", "ANA"]);
    expect(imagesIn(pair.ben.doc.blocks)).toEqual([address]);
  });

  it.each([
    ["a line with a reference image", "Before.\n\nLook at ![pic][1] in this line.\n\n", "this line", "in this line. BEN"],
    ["a line with nothing but a reference image", "Before.\n\n![alone][1]\n\n", "alone", " BEN"],
    ["a list item with a reference image", "Before.\n\n- Look at ![pic][1] in this line.\n- two\n\nAfter\n\n", "this line", "in this line. BEN"],
    ["a line that ends in a link", "Before.\n\n- item [one][1]\n- two\n\nAfter\n\n", "[one]", "item one BEN"],
  ])("keeps what someone offline typed at the end of %s", (_name, markdown, text, end) => {
    const pair = written(markdown);
    typeAfter(pair.ben, text, " BEN");
    expect(pair.session.push(definition).ok).toBe(true);
    const line = pair.lines(isBenFirst).find((one) => one.includes("BEN"));
    expect(line?.endsWith(end), line).toBe(true);
    expect(pair.lines().join("\n")).not.toContain("[1]");
  });

  // Words before, between and after the images of a line, with the image parting the text.
  describe.each([
    ["a paragraph", "Before.\n\nOpen the menu ![pic][1] then save ![two][1] and quit.\n\n"],
    ["a list item", "Before.\n\n- Open the menu ![pic][1] then save ![two][1] and quit.\n- two\n\nAfter\n\n"],
    ["a heading", "Before.\n\n## Open the menu ![pic][1] then save ![two][1] and quit.\n\n"],
  ])("in %s that images part", (_name, markdown) => {
    const places = [["Open", "OpenBEN the menu"], ["then", "thenBEN save"], ["and", "andBEN quit."]] as const;
    const line = "Open the menu ![pic][1] then save ![two][1] and quit.";

    it.each(places)("leaves a caret after '%s' where it is, for both", (word, expected) => {
      const pair = written(markdown);
      for (const editor of [pair.ana, pair.ben]) select(editor, lineWith(editor, word).id, line.indexOf(word) + word.length);
      expect(pair.session.push(definition).ok).toBe(true);
      pair.lines(isBenFirst);
      expect(imagesIn(pair.ana.doc.blocks)).toEqual([address, address]);
      expect(pair.ben.run("insertText", { text: "BEN" }).ok).toBe(true);
      expect(pair.lines(isBenFirst)).toContain(expected);
      expect(pair.ana.run("insertText", { text: "ANA" }).ok).toBe(true);
      expect(pair.lines(isBenFirst).filter((one) => /(BENANA|ANABEN)/.test(one))).toHaveLength(1);
    });

    it.each(places)("keeps what someone offline typed after '%s', and a comment on it, in place", (word, expected) => {
      const pair = written(markdown);
      const { id } = lineWith(pair.ben, word);
      const from = line.indexOf(word);
      expect(pair.ben.apply({ ops: [{ type: "add_mark", blockId: id, from, to: from + word.length, mark: { type: "comment", attrs: { thread: "c1" } } }], actor: pair.ben.actor }).ok).toBe(true);
      select(pair.ben, id, from + word.length);
      expect(pair.ben.run("insertText", { text: "BEN" }).ok).toBe(true);
      expect(pair.session.push(definition).ok).toBe(true);
      const lines = pair.lines(isBenFirst);
      expect(lines).toContain(expected);
      expect(lines.filter((one) => one.includes("BEN"))).toHaveLength(1);
      expect(marked(pair.ana, "comment")).toBe(word);
      expect(imagesIn(pair.ana.doc.blocks)).toEqual([address, address]);
    });
  });

  it.each(["comment", "bold"] as const)("keeps a %s someone offline put on a link's words", (kind) => {
    const pair = written("See [the docs][1] for [more][1] details.\n\n");
    const { id } = lineWith(pair.ben, "the docs");
    select(pair.ben, id, 5, 13);
    if (kind === "bold") expect(pair.ben.run("toggleMark", { type: "bold" }).ok).toBe(true);
    else expect(pair.ben.apply({ ops: [{ type: "add_mark", blockId: id, from: 5, to: 13, mark: { type: "comment", attrs: { thread: "c1" } } }], actor: pair.ben.actor }).ok).toBe(true);
    expect(marked(pair.ben, kind)).toBe("the docs");
    expect(pair.session.push(definition).ok).toBe(true);
    expect(pair.lines(isBenFirst)).toEqual(["See the docs for more details."]);
    expect(marked(pair.ana, kind)).toBe("the docs");
    expect(marked(pair.ana, "link")).toBe("the docs|more");
  });

  it("leaves a line empty that someone offline emptied", () => {
    const pair = written("Before.\n\nSee [the docs][1].\n\n");
    const { id, content } = lineWith(pair.ben, "the docs");
    expect(pair.ben.apply({ ops: [{ type: "remove_inline", blockId: id, offset: 0, length: contentText(content!).length }], actor: pair.ben.actor }).ok).toBe(true);
    expect(pair.session.push(definition).ok).toBe(true);
    expect(pair.lines(isBenFirst)).toEqual(["Before.", ""]);
  });
});
