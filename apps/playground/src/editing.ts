// The view on the real engine, with handles for the view's e2e tests (editing.spec.ts and others).
import { readPastedHtml, readPastedText } from "@molat/elements/paste-html";
import { createEditor, isTextRun, type Block, type Doc, type Editor, type RunOptions } from "@molat/engine";
import { mountView, type EditorView, type InputMode } from "@molat/view";

/** A command the view ran, as the e2e tests read it. */
interface CommandCall {
  readonly command: string;
  readonly args?: Readonly<Record<string, unknown>>;
}

declare global {
  interface Window {
    /** Handles for e2e tests and manual poking in the console. */
    molat: { controller: Editor & { readonly calls: readonly CommandCall[] }; view: EditorView; text(): string };
  }
}

const sample: Doc = {
  blocks: [
    { id: "title", type: "heading", attrs: { level: 1 }, content: [{ text: "Molat playground" }] },
    {
      id: "intro",
      type: "paragraph",
      content: [
        { text: "Type here. " },
        { text: "Bold", marks: [{ type: "bold" }] },
        { text: " and " },
        { text: "italic", marks: [{ type: "italic" }] },
        { text: " text, a mention " },
        { type: "mention", attrs: { id: "u1", label: "ana" } },
        { text: " and a link to " },
        { text: "example.com", marks: [{ type: "link", attrs: { href: "https://example.com" } }] },
        { text: "." },
      ],
    },
    { id: "empty", type: "paragraph", content: [] },
    {
      id: "list",
      type: "bullet_list",
      children: [
        { id: "li1", type: "list_item", children: [{ id: "li1p", type: "paragraph", content: [{ text: "First item" }] }] },
        { id: "li2", type: "list_item", children: [{ id: "li2p", type: "paragraph", content: [{ text: "Second item" }] }] },
      ],
    },
    { id: "rule", type: "horizontal_rule" },
    { id: "last", type: "paragraph", content: [{ text: "Last paragraph." }] },
  ],
};

/** Two short paragraphs with ids p1 and p2, for e2e tests (`?doc=plain`). */
const plain: Doc = {
  blocks: [
    { id: "p1", type: "paragraph", content: [{ text: "one" }] },
    { id: "p2", type: "paragraph", content: [{ text: "two" }] },
  ],
};

/** A paragraph, a captioned table (a header row, a cell merged over two columns) and a paragraph, for the table e2e tests (`?doc=table`). */
const cell = (id: string, text: string, column: string, type = "table_cell", colspan = 1): Block => ({
  id,
  type,
  attrs: colspan > 1 ? { column, colspan } : { column },
  children: [{ id: `p${id}`, type: "paragraph", content: [{ text }] }],
});
const withTable: Doc = {
  blocks: [
    { id: "before", type: "paragraph", content: [{ text: "Before" }] },
    {
      id: "t",
      type: "table",
      children: [
        { id: "cap", type: "table_caption", content: [{ text: "Quarterly" }] },
        { id: "c0", type: "table_column" },
        { id: "c1", type: "table_column", attrs: { width: 160 } },
        { id: "c2", type: "table_column" },
        { id: "r0", type: "table_row", attrs: { header: true }, children: [cell("h1", "Name", "c0", "table_header"), cell("h2", "Q1", "c1", "table_header"), cell("h3", "Q2", "c2", "table_header")] },
        { id: "r1", type: "table_row", children: [cell("a", "Apples", "c0"), cell("b", "Both quarters", "c1", "table_cell", 2)] },
        { id: "r2", type: "table_row", children: [cell("d", "Dates", "c0"), cell("e", "Early", "c1"), cell("f", "Fine", "c2")] },
      ],
    },
    { id: "after", type: "paragraph", content: [{ text: "After" }] },
  ],
};

/** The document as plain text, one line per text block, atoms as "[type]". */
function docText(doc: Doc): string {
  const lines: string[] = [];
  const pending: Block[] = [...doc.blocks].reverse();
  while (pending.length > 0) {
    const block = pending.pop()!;
    const isTextBlock = block.content !== undefined || ["paragraph", "heading", "code_block"].includes(block.type);
    if (isTextBlock) lines.push((block.content ?? []).map((inline) => (isTextRun(inline) ? inline.text : `[${inline.type}]`)).join(""));
    else if (block.children) pending.push(...[...block.children].reverse());
  }
  return lines.join("\n");
}

const params = new URLSearchParams(location.search);
const input = (params.get("input") as InputMode | null) ?? "auto";
const docName = params.get("doc");
const editor = createEditor({ doc: docName === "plain" ? plain : docName === "table" ? withTable : sample });
const calls: CommandCall[] = [];
const run = editor.run.bind(editor);
// The headless editor can't measure or focus, so the view does; every command run is recorded for the tests.
const controller = Object.assign(editor, {
  calls,
  run: (command: string, args?: Readonly<Record<string, unknown>>, options?: RunOptions) => {
    calls.push(args ? { command, args } : { command });
    return run(command, args, options);
  },
  rectOf: (target: Parameters<Editor["rectOf"]>[0]) => view.rectOf(target),
  focus: () => view.focus(),
});
const view = mountView(document.getElementById("editor")!, controller, { input, readPastedHtml: (html) => readPastedHtml(html), readPastedText: (text) => readPastedText(text), ...(docName === "table" ? { schema: editor.schema.spec } : {}) });
window.molat = { controller, view, text: () => docText(controller.doc) };

document.getElementById("mode")!.textContent = view.inputMode;
const state = document.getElementById("state")!;
const showState = () => {
  state.textContent = JSON.stringify({ selection: controller.selection, doc: controller.doc }, null, 2);
};
controller.subscribe(showState);
showState();
