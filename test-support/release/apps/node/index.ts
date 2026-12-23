// The sample app for Node and for Bun: makes a document, edits it, and writes it as Markdown, DOCX and through Yjs.
import assert from "node:assert/strict";
import { exportDocx, importDocx } from "@molat/convert";
import { createEditor, defaultSchemaSpec, type Doc } from "@molat/engine";
import { fromMarkdown, toMarkdown } from "@molat/format";
import { bindEditor, bindYDoc, readDoc } from "@molat/sync";
import * as Y from "yjs";

const read = fromMarkdown("# Notes\n\nHello", defaultSchemaSpec);
assert(read.ok);
const doc: Doc = read.value;

const paragraph = doc.blocks[1]!;
const at = (offset: number) => ({ blockId: paragraph.id, offset });
const editor = createEditor({ doc, selection: { kind: "text", anchor: at(5), head: at(5) } });
assert(editor.command("insertText", { text: " world" }).ok);
assert(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: at(6), head: at(11) } }).ok);
assert(editor.command("toggleMark", { type: "bold" }).ok);
const markdown = toMarkdown(editor.doc);
assert.equal(markdown.trim(), "# Notes\n\nHello **world**");

// A second editor on the same Y.Doc, as a person on another computer would have.
const ydoc = new Y.Doc();
const writer = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
writer.applyOperations(editor.doc.blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
writer.destroy();
const other = createEditor({ doc: readDoc(ydoc) });
const binding = bindEditor(ydoc, other);
assert(other.command("insertText", { text: "My " }).ok);
assert.equal(toMarkdown(readDoc(ydoc)).trim(), "# My Notes\n\nHello **world**");
binding.destroy();

const imported = await importDocx(await exportDocx(editor.doc));
assert.equal(toMarkdown(imported), markdown);
console.log(markdown);
