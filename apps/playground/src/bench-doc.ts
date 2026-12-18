// A large document made the same way every time, for the keystroke benchmark (bench/keystroke.bench.ts).
import type { Block, Doc, Inline } from "@molat/engine";

const WORDS = (
  "the of and to in is that for it with as was on be at by this had not are but from or have an they which " +
  "one you were all we when there can more if no out so said what up its about into than them only other new " +
  "some could time these two may then do first any my now such like our over man me even most made after also " +
  "did many before must through back years where much your way well down should because each just those people"
).split(" ");

/** A small seeded generator (mulberry32), so every run builds the same document. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface BenchDoc {
  readonly doc: Doc;
  readonly wordCount: number;
  readonly blockCount: number;
  /** A paragraph about halfway through, and one a few blocks from the end, for the typing positions. */
  readonly middleParagraphId: string;
  readonly endParagraphId: string;
}

/**
 * Builds a document of at least `targetWords` words: paragraphs with bold, italic and link runs,
 * headings, bullet and ordered lists, and a table every so often.
 */
export function buildBenchDoc(targetWords: number, seed = 1): BenchDoc {
  const random = seededRandom(seed);
  let nextId = 0;
  let wordCount = 0;
  const id = (): string => `b${nextId++}`;
  const words = (count: number): string => {
    wordCount += count;
    const out: string[] = [];
    for (let i = 0; i < count; i++) out.push(WORDS[Math.floor(random() * WORDS.length)]!);
    return out.join(" ");
  };
  const between = (low: number, high: number): number => low + Math.floor(random() * (high - low + 1));

  const richContent = (count: number): Inline[] => {
    const content: Inline[] = [];
    let left = count;
    while (left > 0) {
      const plain = Math.min(left, between(6, 20));
      content.push({ text: words(plain) + " " });
      left -= plain;
      if (left <= 0) break;
      const marked = Math.min(left, between(1, 3));
      const pick = random();
      const mark = pick < 0.5 ? { type: "bold" } : pick < 0.85 ? { type: "italic" } : { type: "link", attrs: { href: "https://example.com/page" } };
      content.push({ text: words(marked), marks: [mark] });
      content.push({ text: " " });
      left -= marked;
    }
    return content;
  };
  const paragraph = (count: number, rich = true): Block => ({ id: id(), type: "paragraph", content: rich ? richContent(count) : [{ text: words(count) }] });
  const list = (type: "bullet_list" | "ordered_list"): Block => ({
    id: id(),
    type,
    children: Array.from({ length: between(3, 6) }, () => ({ id: id(), type: "list_item", children: [paragraph(between(6, 16), false)] })),
  });
  const cell = (column: string, type: string): Block => ({ id: id(), type, attrs: { column }, children: [paragraph(between(1, 3), false)] });
  const table = (): Block => {
    const columns = [id(), id(), id()];
    const row = (header: boolean): Block => ({
      id: id(),
      type: "table_row",
      ...(header ? { attrs: { header: true } } : {}),
      children: columns.map((column) => cell(column, header ? "table_header" : "table_cell")),
    });
    return {
      id: id(),
      type: "table",
      children: [...columns.map((column) => ({ id: column, type: "table_column" })), row(true), row(false), row(false), row(false), row(false)],
    };
  };

  const blocks: Block[] = [];
  for (let n = 0; wordCount < targetWords; n++) {
    if (n % 10 === 0) blocks.push({ id: id(), type: "heading", attrs: { level: 1 + (n % 3) }, content: [{ text: words(between(3, 8)) }] });
    else if (n % 7 === 0) blocks.push(list(n % 14 === 0 ? "ordered_list" : "bullet_list"));
    else if (n % 97 === 0) blocks.push(table());
    else blocks.push(paragraph(between(40, 120)));
  }
  // The positions to type at: plain paragraphs (not lists or tables) at the middle and near the end.
  const paragraphIdAtOrBefore = (index: number): string => {
    for (let i = index; i >= 0; i--) if (blocks[i]!.type === "paragraph") return blocks[i]!.id;
    throw new Error("no paragraph in the benchmark document");
  };
  return {
    doc: { blocks },
    wordCount,
    blockCount: nextId,
    middleParagraphId: paragraphIdAtOrBefore(Math.floor(blocks.length / 2)),
    endParagraphId: paragraphIdAtOrBefore(blocks.length - 5),
  };
}

/** A document of `blockCount` one-word paragraphs, the worst case for per-block cost (first render, #181). */
export function buildManyBlocksDoc(blockCount: number): BenchDoc {
  // At least one block, a whole number of them.
  const count = Math.max(1, Math.floor(blockCount) || 1);
  const blocks: Block[] = [];
  for (let n = 0; n < count; n++) blocks.push({ id: `b${n}`, type: "paragraph", content: [{ text: WORDS[n % WORDS.length]! }] });
  return {
    doc: { blocks },
    wordCount: count,
    blockCount: count,
    middleParagraphId: blocks[Math.floor(count / 2)]!.id,
    endParagraphId: blocks[Math.max(0, count - 5)]!.id,
  };
}
