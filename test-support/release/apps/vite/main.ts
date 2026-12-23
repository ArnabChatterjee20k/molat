// The sample app for Vite: an editor with its menus, a chart, a picture, code and equations, and its document as Markdown and PDF.
import "@molat/elements";
import "@molat/elements/styles.css";
import { chartBlock } from "@molat/charts";
import { createEditor, defaultSchemaSpec, schemaWithBlocks } from "@molat/engine";
import { fromMarkdown, toMarkdown } from "@molat/format";

const picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABaAQAAAAAXvWD/AAAAHUlEQVR42mNYhQUwjAqOCo4KjgqOCo4KjgpSJggAbEWrjcnG6D0AAAAASUVORK5CYII=";
const written = `# Notes

Hello

\`\`\`js
const answer = 42;
\`\`\`

![Stripes](${picture})

\`\`\`chart
{"version":1,"type":"column","x":"Region","y":["Sales"]}
Region,Sales
North,10
South,20
\`\`\`

${Array.from({ length: 60 }, (_, line) => `Line ${line + 1}`).join("\n\n")}

In a line: $E = mc^2$

$$
\\frac{1}{2}
$$
`;
const blocks = [chartBlock];
const read = fromMarkdown(written, schemaWithBlocks(defaultSchemaSpec, blocks), { blocks });
if (!read.ok) throw new Error(read.error.message);
const controller = createEditor({ doc: read.value, blocks });

const editor = document.querySelector("molat-editor")!;
editor.viewOptions = { customBlocks: blocks };
editor.controller = controller;
document.querySelector("molat-toolbar")!.controller = controller;
document.querySelector("molat-block-menu")!.controller = controller;
for (const menu of document.querySelectorAll<HTMLElementTagNameMap["molat-slash-menu"] | HTMLElementTagNameMap["molat-emoji-menu"]>("molat-slash-menu, molat-emoji-menu")) {
  menu.controller = controller;
  menu.surface = editor;
}

const markdown = document.querySelector("#markdown")!;
const show = () => void (markdown.textContent = toMarkdown(controller.doc));
editor.addEventListener("molat-change", show);
show();

document.querySelector("#pdf")!.addEventListener("click", async () => {
  const { exportPdf } = await import("@molat/pdf");
  const file = await exportPdf(controller.doc);
  document.querySelector("output")!.textContent = new TextDecoder().decode(file.subarray(0, 5));
});
