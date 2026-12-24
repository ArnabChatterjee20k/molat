// Reference links in a streamed answer: the definitions come at the end, long after the links went into the document.
import { createEditor, defaultSchemaSpec, findBlock, findSuggestions, validateDoc } from "@molat/engine";
import type { Actor, Block, Editor } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createMarkdownStreamReader, fromMarkdown, startStreamSession, type StreamSession, type StreamSessionOptions } from "../src/index.ts";

const sizes = [1, 3, 7, 50, 200, Number.POSITIVE_INFINITY];
const agent: Actor = { kind: "agent", id: "writer" };

function setup(options: Partial<StreamSessionOptions> = {}): { editor: Editor; session: StreamSession } {
  const editor = createEditor({ doc: { blocks: [{ id: "start", type: "paragraph", content: [{ text: "Start" }] }, { id: "end", type: "paragraph", content: [{ text: "End" }] }] } });
  const started = startStreamSession({ controller: editor, schema: editor.schema.spec, at: { after: "start" }, ...options });
  if (!started.ok) throw new Error(started.error.message);
  return { editor, session: started.value };
}

function push(session: StreamSession, text: string, size = Number.POSITIVE_INFINITY): void {
  for (let from = 0; from < text.length; from += size) {
    const pushed = session.push(text.slice(from, from + size));
    if (!pushed.ok) throw new Error(pushed.error.message);
    if (size === Number.POSITIVE_INFINITY) break;
  }
}

function finish({ editor, session }: { editor: Editor; session: StreamSession }): readonly Block[] {
  const finished = session.finish();
  if (!finished.ok) throw new Error(finished.error.message);
  const valid = validateDoc(editor.doc, editor.schema);
  if (!valid.ok) throw new Error(valid.error.message);
  return editor.doc.blocks.slice(1, -1);
}

function shapeOf(blocks: readonly Block[]): unknown {
  return JSON.parse(JSON.stringify(blocks, (key, value) => (key === "id" || key === "column" || key === "suggestion" || key === "title" || (key === "attrs" && Object.entries(value as object).every(([name, attr]) => name === "checked" && attr === false)) ? undefined : value)));
}

function readWhole(text: string): unknown {
  const read = fromMarkdown(text, defaultSchemaSpec);
  if (!read.ok) throw new Error(read.error.message);
  return shapeOf(read.value.blocks);
}

/** The text of the blocks, a line for each, with the address of each link after it. */
function linesOf(blocks: readonly Block[]): string[] {
  return blocks.flatMap((block) =>
    block.content
      ? block.content.map((inline) => ("text" in inline ? inline.text : "\n") + (inline.marks?.some(({ type }) => type === "link") ? `<${String(inline.marks.find(({ type }) => type === "link")!.attrs?.href)}>` : "")).join("").split("\n")
      : linesOf(block.children ?? []),
  );
}

const address = "https://example.com/docs";
const cases: [string, string][] = [
  ["the issue's text", "See [the docs][1] and [guide].\n\nMore.\n\n[1]: https://example.com/docs\n[guide]: https://example.com/guide\n"],
  ["definitions with titles and spaces in the label", 'See [the docs][The  Docs].\n\nMore.\n\n[the docs]: <https://example.com/docs> "Docs"\n'],
  ["bold text in and around links", "**See [the *docs*][1] now**, `[1]` and [x][].\n\nMore.\n\n[1]: /docs\n\n[x]: mailto:a@example.com\n"],
  ["definitions first", "[1]: https://example.com/docs\n\nMore.\n\nSee [the docs][1].\n"],
  ["the first of two definitions", "See [a][1].\n\n[1]: https://example.com/one\n\n[1]: https://example.com/two\n\nAnd [b][1].\n"],
  ["a list", "- See [the docs][1]\n- and\n  - [guide]\n- more [docs][1]\n\nMore.\n\n[1]: https://example.com/docs\n\n[guide]: https://example.com/guide\n"],
  ["a list that becomes a task list", "- See [the docs][1]\n- and [guide]\n- [ ] more\n\nMore.\n\n[1]: https://example.com/docs\n[guide]: https://example.com/guide\n"],
  ["a table, a heading and a quote", "# About [docs][1]\n\n| A | B |\n| --- | --- |\n| [docs][1] | ![pic][2] |\n\n> Quoted [docs][1]\n\n[1]: https://example.com/docs\n[2]: https://example.com/p.png\n"],
  ["an image on its own", "Before.\n\n![A chart][c]\n\nAfter.\n\n[c]: https://example.com/c.png \"Sales\"\n\nLast.\n"],
  ["an image at the end, then more text", "Before.\n\n![A chart][c]\n\n[c]: https://example.com/c.png\n\nLast.\n"],
  ["an image in the middle of text", "One ![A chart][c] two.\n\n- a\n\n  ![A chart][c]\n- b\n\nAfter.\n\n[c]: https://example.com/c.png\n"],
  ["images around a list in an item", "1. Open ![menu][a] first.\n\n   - a step\n\n   Then ![dialog][a] opens.\n\nDone.\n\n[a]: https://example.com/a.png\n"],
  ["images around a list in a quote", "> ![a][1] ![b][1]\n>\n> - a step\n>\n> ![c][1]\n\nDone.\n\n[1]: https://example.com/a.png\n"],
  ["unsafe addresses", "See [the docs][1] and ![pic][2].\n\nMore.\n\n[1]: javascript:alert(1)\n[2]: javascript:alert(2)\n\nEnd.\n"],
  ["emoji next to links", "😀[😁][1]😂 [😀][1]\n\nMore.\n\n[1]: https://example.com/docs\n"],
  ["a definition in the last, unfinished line", "See [the docs][1].\n\nMore.\n\n[1]: https://example.com/docs"],
  ["labels nobody defines", "See [the docs][9], a[0] and [ ].\n\n[1]: https://example.com/docs\n"],
];

describe("a streamed answer with reference links", () => {
  test.each(cases)("%s: reads as the whole text does", (_name, text) => {
    const whole = readWhole(text);
    for (const size of sizes) {
      for (const options of [{}, { actor: agent }, { asSuggestion: { author: agent } }]) {
        const streaming = setup(options);
        push(streaming.session, text, size);
        expect(shapeOf(finish(streaming)), `pieces of ${size}, ${JSON.stringify(options)}`).toEqual(whole);
        expect(streaming.session.blockIds).toEqual(streaming.editor.doc.blocks.slice(1, -1).map(({ id }) => id));
        expect(findSuggestions(streaming.editor.doc)).toEqual([]);
      }
    }
  });

  test("a link gets its address as soon as the definition is there", () => {
    const { editor, session } = setup();
    push(session, "See [the docs][1].\n\n");
    expect(linesOf(editor.doc.blocks)[1]).toBe("See [the docs][1].");
    push(session, `[1]: ${address}\n\n`);
    expect(linesOf(editor.doc.blocks)[1]).toBe(`See the docs<${address}>.`);
  });

  test.each(cases)("%s: one undo or a cancel takes all of it out", (_name, text) => {
    for (const options of [{}, { actor: agent }, { asSuggestion: { author: agent } }]) {
      const { editor, session } = setup(options);
      const original = editor.doc;
      push(session, text, 7);
      expect(session.cancel().ok).toBe(true);
      expect(editor.doc).toEqual(original);
      expect(session.keptBlockIds).toEqual([]);
    }
    const streaming = setup();
    const original = streaming.editor.doc;
    push(streaming.session, text, 7);
    finish(streaming);
    expect(streaming.editor.run("undo").ok).toBe(true);
    expect(streaming.editor.doc).toEqual(original);
  });

  test.each(cases)("%s: accepting the suggestion keeps all of it, rejecting takes all of it out", (_name, text) => {
    for (const isAccepted of [true, false]) {
      const streaming = setup({ asSuggestion: { author: agent } });
      const { editor } = streaming;
      const original = editor.doc;
      push(streaming.session, text, 7);
      finish(streaming);
      const { suggestion } = editor.doc.blocks[1]!.suggestion!;
      expect(editor.run(isAccepted ? "acceptSuggestion" : "rejectSuggestion", { suggestion }).ok).toBe(true);
      if (isAccepted) expect(shapeOf(editor.doc.blocks.slice(1, -1))).toEqual(readWhole(text));
      else expect(editor.doc).toEqual(original);
      expect(JSON.stringify(editor.doc)).not.toContain('"suggestion"');
    }
  });

  test("a caret in the text stays where it is", () => {
    const { editor, session } = setup({ actor: agent });
    push(session, "See [the docs][1] now.\n\n");
    const caret = { blockId: session.blockIds[0]!, offset: "See [the docs][1] no".length };
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    push(session, `[1]: ${address}\n\n`);
    expect(editor.selection).toMatchObject({ kind: "text", head: { blockId: caret.blockId, offset: "See the docs no".length } });
  });
});

describe("a line with a reference image whose address comes later", () => {
  const definitions = "[1]: https://example.com/1.png\n[2]: https://example.com/2.png\n[3]: https://example.com/3\n\n";
  const idOf = (editor: Editor, text: string): string | undefined => {
    const stack = [...editor.doc.blocks];
    for (let block = stack.pop(); block; block = stack.pop()) {
      if (block.content?.some((inline) => "text" in inline && inline.text.includes(text))) return block.id;
      stack.push(...(block.children ?? []));
    }
    return undefined;
  };

  // Everything at once, so the lines are read together: each has to be matched with what it became.
  const text = "First line.\n\n![only][1]\n\nonly\n\nSee ![a][1] and ![b][2] here.\n\n![start][1] then [words][3].\n\n**Bold** ![mid][2] and *rest* of it.\n\n# Title ![t][1]\n\n- item ![i][1] one\n\n  ![second][2]\n\n  - nested ![n][2] two\n\n  tail ![t][1]\n- last\n\n> quoted ![q][1]\n\n| A |\n| --- |\n| cell ![c][2] |\n\nEnd.\n\n";
  const words = ["First", "See", "then", "Bold", "Title", "item", "nested", "tail", "last", "quoted", "cell", "End"];

  test.each([1, 7, Number.POSITIVE_INFINITY])("keeps the block of every line that has text (pieces of %i)", (size) => {
    for (const options of [{}, { actor: agent }, { asSuggestion: { author: agent } }]) {
      const streaming = setup(options);
      push(streaming.session, text, size);
      const before = words.map((word) => idOf(streaming.editor, word));
      expect(before).not.toContain(undefined);
      push(streaming.session, definitions, size);
      expect(words.map((word) => idOf(streaming.editor, word))).toEqual(before);
      expect(shapeOf(finish(streaming))).toEqual(readWhole(text + definitions));
      expect(streaming.session.blockIds).toEqual(streaming.editor.doc.blocks.slice(1, -1).map(({ id }) => id));
    }
  });

  test("gives the images of one line their addresses one by one", () => {
    const streaming = setup();
    push(streaming.session, "See ![a][1] and ![b][2] in [here][3].\n\n");
    const id = idOf(streaming.editor, "See");
    for (const definition of ["[2]: https://example.com/2.png\n\n", "[3]: https://example.com/3\n\n", "[1]: https://example.com/1.png\n\n"]) {
      push(streaming.session, definition);
      expect(idOf(streaming.editor, "See")).toBe(id);
    }
    expect(shapeOf(finish(streaming))).toEqual(readWhole(`See ![a][1] and ![b][2] in [here][3].\n\n${definitions}`));
  });

  test.each([
    ["Compare ![before](https://e.com/1) ![after][2]\n\n", "[2]: https://e.com/2\n\n"],
    ["Made by [![logo][logo]][home]\n\n", "[logo]: https://e.com/2\n\n[home]: https://e.com/3\n\n"],
    ["One ![a][1] two ![b][2] **three** ![c][1]![d][2]\n\n", "[1]: https://e.com/1\n\n[2]: https://e.com/2\n\n"],
    ["- ![a][1] ![b][2]\n- ![same](https://e.com/1) ![same][1] x ![same][1]\n\nMore.\n\n", "[2]: https://e.com/2\n\n[1]: https://e.com/1\n\n"],
  ])("arrives to its end wherever the caret is: %s", (line, late) => {
    const whole = `${line}${late}Last words.\n`;
    for (const options of [{}, { actor: agent }, { asSuggestion: { author: agent } }]) {
      for (let place = 0; place < 60; place++) {
        const streaming = setup(options);
        const { editor, session } = streaming;
        push(session, line);
        const spots: { blockId: string; offset: number }[] = [];
        const stack = [...editor.doc.blocks];
        for (let block = stack.shift(); block; block = stack.shift()) {
          stack.push(...(block.children ?? []));
          const { id, content } = block;
          const length = content?.reduce((sum, inline) => sum + ("text" in inline ? inline.text.length : 1), 0) ?? -1;
          for (let offset = 0; offset <= length; offset += 3) spots.push({ blockId: id, offset });
        }
        const caret = spots[place];
        if (!caret) break;
        expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } }).ok).toBe(true);
        push(session, `${late}Last words.\n`, 10);
        // Only a line that the caret is in may stay when it is empty.
        const withoutEmpty = (value: string): string => value.replaceAll('{"type":"paragraph","content":[]},', "").replaceAll(',{"type":"paragraph","content":[]}', "");
        expect(withoutEmpty(JSON.stringify(shapeOf(finish(streaming))))).toBe(JSON.stringify(readWhole(whole)));
      }
    }
  });

  test("a cancel after it takes the images out too, and one undo as well", () => {
    for (const isCancelled of [true, false]) {
      const { editor, session } = setup();
      const original = editor.doc;
      push(session, text);
      push(session, `${definitions}More.\n\n`);
      expect((isCancelled ? session.cancel() : editor.run("undo")).ok).toBe(true);
      expect(editor.doc).toEqual(original);
    }
  });
});

describe("a link whose text someone changed before its definition came", () => {
  /** Types a word at the start of the answer's first block. */
  const type = (editor: Editor, blockId: string): void => {
    expect(editor.apply({ ops: [{ type: "insert_inline", blockId, offset: 0, inlines: [{ text: "Hm. " }] }], actor: editor.actor }).ok).toBe(true);
  };

  test.each([1, 7, Number.POSITIVE_INFINITY])("keeps their text, and the address is shown (pieces of %i)", (size) => {
    const streaming = setup();
    const { editor, session } = streaming;
    push(session, "See [the docs][1].\n\nAnd [the guide][2].\n\n", size);
    type(editor, session.blockIds[0]!);
    push(session, `[1]: ${address} "Docs"\n[2]: https://example.com/guide\n\nLast.\n`, size);
    const lines = linesOf(finish(streaming));
    expect(lines.slice(0, 2)).toEqual(["Hm. See [the docs][1].", "And the guide<https://example.com/guide>."]);
    expect(lines.slice(2).sort()).toEqual(["Last.", `[1]: ${address}<${address}> "Docs"`]);
  });

  test("an image they moved stays text, and its address is shown", () => {
    const streaming = setup();
    const { editor, session } = streaming;
    push(session, "One.\n\n![A chart][c]\n\n");
    type(editor, session.blockIds[1]!);
    push(session, "[c]: https://example.com/c.png\n\n");
    expect(linesOf(finish(streaming))).toEqual(["One.", "Hm. ![A chart][c]", "[c]: https://example.com/c.png<https://example.com/c.png>"]);
  });

  test("nothing is shown for a link they removed", () => {
    const streaming = setup();
    const { editor, session } = streaming;
    push(session, "One.\n\nSee [the docs][1].\n\nTwo.\n\n");
    expect(editor.apply({ ops: [{ type: "remove_block", blockId: session.blockIds[1]! }], actor: editor.actor }).ok).toBe(true);
    push(session, `[1]: ${address}\n\n`);
    expect(linesOf(finish(streaming))).toEqual(["One.", "Two."]);
  });

  test.each(["Pic ![x][a] and [guide][b].", "[guide][b] and ![x][a]", "See [guide][b], then ![x][a] here.", "See [guide][b], then ![x][a] **here** and ![y][a] there.", "![x][a] and [guide][b].", "**Pic** ![x][a] and [guide][b]."])("shows each address that comes for %s", (line) => {
    for (const change of ["typing", "undo"]) {
      const streaming = setup();
      const { editor, session } = streaming;
      push(session, `${line}\n\n`);
      type(editor, change === "typing" ? session.blockIds[0]! : "end");
      push(session, "[a]: https://example.com/a.png\n\n");
      if (change === "undo") expect(editor.run("undo").ok).toBe(true);
      push(session, "[b]: https://example.com/b\n\nLast.\n");
      const lines = linesOf(finish(streaming)).join("\n");
      expect(lines, change).toContain("https://example.com/b");
      if (change === "typing") expect(lines).toContain("https://example.com/a.png");
    }
  });

  test("shows the address when they joined the line to the one before", () => {
    const streaming = setup();
    const { editor, session } = streaming;
    push(session, "One.\n\nSee [guide][b].\n\nTwo.\n\n");
    const caret = { blockId: session.blockIds[1]!, offset: 0 };
    expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } }).ok).toBe(true);
    expect(editor.run("deleteBackward").ok).toBe(true);
    push(session, `[b]: ${address}\n\n`);
    expect(linesOf(finish(streaming))).toEqual(["One.See [guide][b].", "Two.", `[b]: ${address}<${address}>`]);
  });

  test.each([
    ["the definition", `[b]: ${address}\n\n`, ["One.See [guide][b].", `[b]: ${address}<${address}>`]],
    ["more text", "Two.\n\nThree.\n\n", ["One.See [guide][b].", "Two.", "Three."]],
  ])("goes on with %s after they joined the last line to the one before", (_name, rest, expected) => {
    const streaming = setup();
    const { editor, session } = streaming;
    push(session, "One.\n\nSee [guide][b].\n\n");
    const caret = { blockId: session.blockIds[1]!, offset: 0 };
    expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } }).ok).toBe(true);
    expect(editor.run("deleteBackward").ok).toBe(true);
    push(session, rest);
    expect(linesOf(finish(streaming))).toEqual(expected);
  });

  test("nothing is shown for an unsafe address", () => {
    const streaming = setup();
    push(streaming.session, "See [the docs][1].\n\n");
    type(streaming.editor, streaming.session.blockIds[0]!);
    push(streaming.session, "[1]: javascript:alert(1)\n\n");
    expect(linesOf(finish(streaming))).toEqual(["Hm. See [the docs][1]."]);
  });

  test("a definition in a list is shown after the list", () => {
    const streaming = setup();
    push(streaming.session, "See [the docs][1].\n\n");
    type(streaming.editor, streaming.session.blockIds[0]!);
    push(streaming.session, `- one\n- two\n\n  [1]: ${address}\n- three\n- four\n\nLast.\n`, 5);
    const blocks = finish(streaming);
    expect(blocks.map((block) => block.type)).toEqual(["paragraph", "bullet_list", "paragraph", "paragraph"]);
    expect(linesOf(blocks)).toContain(`[1]: ${address}<${address}>`);
    expect(blocks[1]!.children).toHaveLength(4);
  });

  test("a cancel keeps only the block they changed", () => {
    const { editor, session } = setup();
    push(session, "See [the docs][1].\n\nAnd [the guide][1].\n\n");
    type(editor, session.blockIds[0]!);
    push(session, `[1]: ${address}\n\n`);
    const changed = session.blockIds[0]!;
    expect(session.cancel().ok).toBe(true);
    expect(session.keptBlockIds).toEqual([changed]);
    expect(editor.doc.blocks.map(({ id }) => id)).toEqual(["start", changed, "end"]);
  });
});

test("an answer that ends in an error still gets the addresses that arrived", () => {
  const { editor, session } = setup({ maxPendingLength: 200 });
  push(session, "See [the docs][1].\n\n");
  expect(session.push(`[1]: ${address}\n\n\`\`\`\n${"x".repeat(300)}`).ok).toBe(false);
  expect(findBlock(editor.doc, session.blockIds[0]!)!.content).toContainEqual({ text: "the docs", marks: [{ type: "link", attrs: { href: address } }] });
});

describe("the reader on its own", () => {
  const readAll = (text: string, size: number): Block[] => {
    const reader = createMarkdownStreamReader(defaultSchemaSpec);
    const blocks: Block[] = [];
    for (let from = 0; from < text.length; from += size) {
      const read = reader.push(text.slice(from, from + size));
      if (!read.ok) throw new Error(read.error.message);
      blocks.push(...read.value);
    }
    const rest = reader.finish();
    if (!rest.ok) throw new Error(rest.error.message);
    return [...blocks, ...rest.value];
  };

  test("uses a definition that came before the link", () => {
    expect(linesOf(readAll(`[1]: ${address}\n\nMore.\n\nSee [the docs][1].\n`, 3))).toEqual(["More.", `See the docs<${address}>.`]);
  });

  test("returns a definition that came after the link as text, and one that no link used not at all", () => {
    expect(linesOf(readAll(`See [the docs][1].\n\nMore.\n\n[1]: ${address}\n[2]: https://example.com/2\n`, 3))).toEqual(["See [the docs][1].", "More.", `[1]: ${address}<${address}>`]);
  });
});

describe("a very long answer with many references", () => {
  const many = (count: number, line: (i: number) => string): string => Array.from({ length: count }, (_, i) => line(i)).join("");

  test("a long address used many times doesn't make a document of many times its length", () => {
    const long = `https://example.com/${"a".repeat(60_000)}`;
    const uses = "[1] ".repeat(15_000);
    for (const text of [`${uses}\n\n[1]: ${long}\n\nEnd.\n`, `[1]: ${long}\n\n${uses}\n\nEnd.\n`]) {
      let length = 0;
      let shown = "";
      const { ms } = timeFastest(() => {
        const streaming = setup();
        push(streaming.session, text, 4096);
        const blocks = finish(streaming);
        length = JSON.stringify(blocks).length;
        shown = linesOf(blocks.slice(1)).join("\n");
      });
      expect(length).toBeLessThan(8_000_000);
      expect(shown).toContain(`[1]: ${long}`);
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });

  test("no address is lost past what is remembered", () => {
    const filler = "word ".repeat(200);
    const count = 700;
    const streaming = setup();
    push(streaming.session, many(count, (i) => `See [docs ${i}][${i}]. ${filler}\n\n`) + many(count, (i) => `[${i}]: https://example.com/${i}\n`), 4_096);
    const lines = linesOf(finish(streaming));
    for (let i = 0; i < count; i++) expect(lines.some((line) => line.includes(`<https://example.com/${i}>`)), `address ${i}`).toBe(true);
    expect(lines.filter((line) => line.startsWith("See docs")).length).toBeGreaterThan(400);
  });

  test.each<[string, () => string, number]>([
    ["links, then a definition for each", () => many(1_000, (i) => `See [docs][${i}].\n\n`) + many(1_000, (i) => `[${i}]: https://example.com/${i}\n\n`), 64],
    ["one long paragraph, then its definitions one by one", () => `${many(3_000, (i) => `[docs][${i}] `)}\n\n${many(3_000, (i) => `[${i}]: /${i}\n\n`)}`, 32],
    ["one definition for thousands of links", () => `${many(3_000, () => "See [docs][1].\n\n")}[1]: /docs\n\n`, 1_000],
    ["thousands of images that turn into blocks", () => `${many(2_000, () => "![a][1]\n\n")}[1]: /a.png\n\n`, 1_000],
    ["labels nobody defines", () => many(4_000, (i) => `[a${i}] [b${i}] [c${i}]\n\n`), 1_000],
    ["definitions nobody uses", () => many(8_000, (i) => `[a${i}]: https://example.com/${i}\n\n`), 1_000],
    ["brackets that never close", () => `${"[".repeat(100_000)}\n\n[1]: /a\n\n`, 4_096],
    ["brackets in brackets", () => `${"[".repeat(50_000)}${"]".repeat(50_000)}\n\n[1]: /a\n\n`, 4_096],
  ])("%s: within the time budget", (_name, makeText, size) => {
    const text = makeText();
    const run = () => {
      const streaming = setup();
      push(streaming.session, text, size);
      return finish(streaming);
    };
    run();
    const { ms } = timeFastest(run);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  test("a paragraph of images that would pass the block limit stays text, with the address shown", () => {
    const streaming = setup({ maxBlocks: 100 });
    push(streaming.session, `${"![a][1] ".repeat(500)}\n\n`);
    push(streaming.session, "[1]: https://example.com/a.png\n\n");
    const blocks = finish(streaming);
    expect(blocks.map(({ type }) => type)).toEqual(["paragraph", "paragraph"]);
    expect(linesOf(blocks)[1]).toBe("[1]: https://example.com/a.png<https://example.com/a.png>");
  });
});
