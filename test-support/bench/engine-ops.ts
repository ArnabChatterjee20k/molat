// What the engine and the formats cost on a 200,000-word document, with no browser: loading it, applying a
// keystroke transaction, and writing it out (#36). The browser side (keystroke latency to the end of the render,
// first render) is apps/playground/bench/keystroke.bench.ts.
//
// Run: node test-support/bench/engine-ops.ts   (the CI `bench` job does). The document is generated here from a
// seed, the same every time, and nothing is written to disk but the results in bench-results/.
// Budgets are 8 to 100 times the medians measured on a CI runner (about 30 ms to load, 320 ms to parse Markdown, 0.02 ms
// per typed character), so shared-runner noise doesn't fail a build.
// Each operation is run once to warm up and then RUNS times; the number compared with its budget is the median.
import { createEditor, type Block, type Doc, type Editor } from "@molat/engine";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "@molat/format";
import { buildBenchDoc } from "../../apps/playground/src/bench-doc.ts";
import { median, percentile, report, type Measurement } from "./budget.ts";

const WORDS = 200_000;
const RUNS = 5;
const KEYS_PER_ROUND = 100;
const KEY_ROUNDS = 5;
const KEY_WARM_UP = 20;
/** Blocks per piece when reading Markdown or HTML back: readers cap one input at 256 KiB and a work estimate, by design. */
const BLOCKS_PER_PIECE = 25;

const built = buildBenchDoc(WORDS);
const doc: Doc = built.doc;

/** Milliseconds of the median of RUNS runs, after one warm-up run. */
function timed<T>(fn: () => T): number {
  fn();
  const samples: number[] = [];
  for (let run = 0; run < RUNS; run++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return median(samples);
}

function mustBeOk<T>(result: { ok: true; value: T } | { ok: false; error: { message: string; code?: string } }, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${result.error.code ?? ""} ${result.error.message}`);
  return result.value;
}

const pieces: Doc[] = [];
for (let i = 0; i < doc.blocks.length; i += BLOCKS_PER_PIECE) pieces.push({ blocks: doc.blocks.slice(i, i + BLOCKS_PER_PIECE) });
const schema = createEditor({ doc }).schema.spec;

const json = JSON.stringify(doc);
const markdownPieces = pieces.map((piece) => toMarkdown(piece, { ids: true }));
const htmlPieces = pieces.map((piece) => toHTML(piece));

// Read back in pieces, then check nothing was lost: the benchmark is only worth anything if it reads the whole document.
const countBlocks = (blocks: readonly Block[]): number => blocks.reduce((sum, block) => sum + 1 + countBlocks(block.children ?? []), 0);
const readMarkdown = (): number => markdownPieces.reduce((sum, text) => sum + countBlocks(mustBeOk(fromMarkdown(text, schema), "fromMarkdown").blocks), 0);
const readHtml = (): number => htmlPieces.reduce((sum, text) => sum + countBlocks(mustBeOk(fromHTML(text, schema), "fromHTML").blocks), 0);
const expectedBlocks = countBlocks(doc.blocks);
for (const [name, count] of [["markdown", readMarkdown()], ["html", readHtml()]] as const) {
  if (count < expectedBlocks * 0.9) throw new Error(`${name} read back ${count} blocks of ${expectedBlocks}`);
}

const measurements: Measurement[] = [];
const add = (name: string, value: number, budget: number, envName: string, note?: string): void => {
  measurements.push({ name, value, unit: "ms", budget, envName, ...(note ? { note } : {}) });
};

// Load and parse.
add("load: create editor from a document value", timed(() => createEditor({ doc })), 400, "MOLAT_BENCH_LOAD_MS");
add("parse: JSON text to document, then create editor", timed(() => createEditor({ doc: JSON.parse(json) as Doc })), 400, "MOLAT_BENCH_PARSE_JSON_MS");
add("parse: Molat Markdown to document", timed(readMarkdown), 2500, "MOLAT_BENCH_PARSE_MARKDOWN_MS", `${pieces.length} pieces`);
add("parse: HTML to document", timed(readHtml), 800, "MOLAT_BENCH_PARSE_HTML_MS", `${pieces.length} pieces`);

// Serialize.
add("serialize: document to Molat Markdown", timed(() => pieces.map((piece) => toMarkdown(piece, { ids: true }))), 2500, "MOLAT_BENCH_SERIALIZE_MARKDOWN_MS");
add("serialize: document to HTML", timed(() => pieces.map((piece) => toHTML(piece))), 300, "MOLAT_BENCH_SERIALIZE_HTML_MS");
add("serialize: document to JSON text", timed(() => JSON.stringify(doc)), 100, "MOLAT_BENCH_SERIALIZE_JSON_MS");

// A keystroke transaction: the engine's cost of one typed character, Enter or Backspace, with the caret in the middle
// and near the end of the document. The number is the median, over several rounds, of each round's p95.
function placeCaret(editor: Editor, blockId: string): void {
  const point = { blockId, offset: 5 };
  mustBeOk(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point }, addToHistory: false }), "placeCaret");
}
function keystrokeP95(editor: Editor, run: () => void): number {
  for (let i = 0; i < KEY_WARM_UP; i++) run();
  const roundP95s: number[] = [];
  for (let round = 0; round < KEY_ROUNDS; round++) {
    const samples: number[] = [];
    for (let i = 0; i < KEYS_PER_ROUND; i++) {
      const start = performance.now();
      run();
      samples.push(performance.now() - start);
    }
    roundP95s.push(percentile(samples.sort((a, b) => a - b), 95));
  }
  return median(roundP95s);
}
const editor = createEditor({ doc });
for (const [position, blockId] of [["middle", built.middleParagraphId], ["end", built.endParagraphId]] as const) {
  placeCaret(editor, blockId);
  const type = () => mustBeOk(editor.run("insertText", { text: "a" }), "insertText");
  add(`keystroke: type a character, p95 (${position})`, keystrokeP95(editor, type), 2, `MOLAT_BENCH_KEY_TYPE_${position.toUpperCase()}_MS`);
  const enterThenBackspace = () => {
    mustBeOk(editor.run("splitBlock"), "splitBlock");
    mustBeOk(editor.run("deleteBackward"), "deleteBackward");
  };
  add(`keystroke: Enter then Backspace, p95 (${position})`, keystrokeP95(editor, enterThenBackspace), 5, `MOLAT_BENCH_KEY_ENTER_${position.toUpperCase()}_MS`, "one round trip");
}

const over = report(
  "engine-ops",
  `Engine and format benchmark (${built.wordCount.toLocaleString("en")} words, ${built.blockCount.toLocaleString("en")} blocks, Node ${process.version})`,
  `Median of ${RUNS} runs after a warm-up; keystrokes are the median of ${KEY_ROUNDS} rounds of ${KEYS_PER_ROUND}. Markdown and HTML are read back in pieces of ${BLOCKS_PER_PIECE} blocks, because readers cap one input's size. CI fails when a measure reaches its budget.`,
  measurements,
);
if (over.length > 0) {
  console.error(`Over budget: ${over.join("; ")}`);
  process.exit(1);
}
