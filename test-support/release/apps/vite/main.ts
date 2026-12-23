// The sample app for Vite: an editor with a toolbar and a slash menu, and its document as Markdown below it.
import "@molat/elements";
import "@molat/elements/styles.css";
import { createEditor, defaultSchemaSpec } from "@molat/engine";
import { fromMarkdown, toMarkdown } from "@molat/format";

const read = fromMarkdown("# Notes\n\nHello", defaultSchemaSpec);
if (!read.ok) throw new Error(read.error.message);
const controller = createEditor({ doc: read.value });

const editor = document.querySelector("molat-editor")!;
const menu = document.querySelector("molat-slash-menu")!;
editor.controller = controller;
document.querySelector("molat-toolbar")!.controller = controller;
menu.controller = controller;
menu.surface = editor;

const markdown = document.querySelector("#markdown")!;
const show = () => void (markdown.textContent = toMarkdown(controller.doc));
editor.addEventListener("molat-change", show);
show();
