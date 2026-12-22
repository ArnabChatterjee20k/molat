// What the engine and the formats cost on a 200,000-word document, with no browser: loading it, applying a
// keystroke transaction, and writing it out (#36). The browser side (keystroke latency to the end of the render,
// first render) is apps/playground/bench/keystroke.bench.ts.
//
// Run: node test-support/bench/engine-ops.ts   (the CI `bench` job does). The document is generated here from a
// seed, the same every time, and nothing is written to disk but the results in bench-results/.
// Markdown and HTML are written and read as the whole document, with the readers' size and work caps lifted, so a cost
// that grows faster than the document does shows up here (#593).
// Budgets are 7 to 100 times the medians measured on a CI runner in December 2026 (about 33 ms to load, 130 ms to read and
// 115 ms to write Markdown, 110 ms to read and 38 ms to write HTML, 0.02 to 0.04 ms per typed character), so
// shared-runner noise doesn't fail a build.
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
/** Readers cap one input's size and parsing work by default (for the main thread); this benchmark reads the whole document. */
const WHOLE_DOCUMENT = { maxLength: Number.MAX_SAFE_INTEGER, maxWork: Number.MAX_SAFE_INTEGER };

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

const schema = createEditor({ doc }).schema.spec;

const json = JSON.stringify(doc);
const markdown = toMarkdown(doc, { ids: true });
const html = toHTML(doc);
const readMarkdown = (): Doc => mustBeOk(fromMarkdown(markdown, schema, WHOLE_DOCUMENT), "fromMarkdown");
const readHtml = (): Doc => mustBeOk(fromHTML(html, schema, WHOLE_DOCUMENT), "fromHTML");

// Read back, then check nothing was lost: the benchmark is only worth anything if it reads the whole document. Every
// block must come back with its type, at its depth and in its place, so losing one kind of block fails too.
/** Each block's nesting depth and type, in document order. */
const outline = (blocks: readonly Block[], depth = 0, out: string[] = []): string[] => {
  for (const block of blocks) {
    out.push(`${depth} ${block.type}`);
    outline(block.children ?? [], depth + 1, out);
  }
  return out;
};
const expected = outline(doc.blocks);
for (const [name, read] of [["markdown", readMarkdown()], ["html", readHtml()]] as const) {
  const got = outline(read.blocks);
  const at = expected.findIndex((line, i) => got[i] !== line);
  if (at !== -1 || got.length !== expected.length) {
    const where = at === -1 ? expected.length : at;
    throw new Error(`${name} read back ${got.length} blocks of ${expected.length}; block ${where} is "${got[where] ?? "missing"}", expected "${expected[where] ?? "none"}" (depth and type)`);
  }
}

const measurements: Measurement[] = [];
const add = (name: string, value: number, budget: number, envName: string, note?: string): void => {
  measurements.push({ name, value, unit: "ms", budget, envName, ...(note ? { note } : {}) });
};

// Load and parse.
add("load: create editor from a document value", timed(() => createEditor({ doc })), 400, "MOLAT_BENCH_LOAD_MS");
add("parse: JSON text to document, then create editor", timed(() => createEditor({ doc: JSON.parse(json) as Doc })), 400, "MOLAT_BENCH_PARSE_JSON_MS");
add("parse: Molat Markdown to document", timed(readMarkdown), 2500, "MOLAT_BENCH_PARSE_MARKDOWN_MS", `${Math.round(markdown.length / 1000).toLocaleString("en")}k characters`);
add("parse: HTML to document", timed(readHtml), 800, "MOLAT_BENCH_PARSE_HTML_MS", `${Math.round(html.length / 1000).toLocaleString("en")}k characters`);

// Serialize.
add("serialize: document to Molat Markdown", timed(() => toMarkdown(doc, { ids: true })), 2500, "MOLAT_BENCH_SERIALIZE_MARKDOWN_MS");
add("serialize: document to HTML", timed(() => toHTML(doc)), 300, "MOLAT_BENCH_SERIALIZE_HTML_MS");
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
  `Median of ${RUNS} runs after a warm-up; keystrokes are the median of ${KEY_ROUNDS} rounds of ${KEYS_PER_ROUND}. Markdown and HTML are written and read as the whole document, with the readers' size and work caps lifted. CI fails when a measure reaches its budget.`,
  measurements,
);
if (over.length > 0) {
  console.error(`Over budget: ${over.join("; ")}`);
  process.exit(1);
}
