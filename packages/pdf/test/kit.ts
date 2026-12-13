// Test helpers: build documents, and read PDFs back with pdf.js (an independent reader).
import type { Block, Doc, Inline, Mark } from "@molat/engine";

let counter = 0;
const nextId = () => `b${++counter}`;

export const text = (value: string, ...marks: Mark[]): Inline => (marks.length > 0 ? { text: value, marks } : { text: value });
export const bold: Mark = { type: "bold" };
export const italic: Mark = { type: "italic" };
export const underline: Mark = { type: "underline" };
export const strike: Mark = { type: "strike" };
export const code: Mark = { type: "code" };
export const sub: Mark = { type: "subscript" };
export const sup: Mark = { type: "superscript" };
export const link = (href: string): Mark => ({ type: "link", attrs: { href } });
export const highlight = (color: string | null): Mark => ({ type: "highlight", attrs: { color } });
export const hardBreak: Inline = { type: "hard_break" };

export const p = (...content: Inline[]): Block => ({ id: nextId(), type: "paragraph", content });
export const h = (level: number, ...content: Inline[]): Block => ({ id: nextId(), type: "heading", attrs: { level }, content });
export const withId = (id: string, block: Block): Block => ({ ...block, id });
export const codeBlock = (value: string, language: string | null = null): Block => ({
  id: nextId(),
  type: "code_block",
  attrs: { language },
  content: value ? [{ text: value }] : [],
});
export const hr = (): Block => ({ id: nextId(), type: "horizontal_rule" });
export const image = (src: string, alt: string | null, width?: number, height?: number): Block => ({
  id: nextId(),
  type: "image",
  attrs: { src, alt, ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}) },
});
export const quote = (...children: Block[]): Block => ({ id: nextId(), type: "blockquote", children });
export const li = (...children: Block[]): Block => ({ id: nextId(), type: "list_item", children });
export const task = (checked: boolean, ...children: Block[]): Block => ({ id: nextId(), type: "task_item", attrs: { checked }, children });
export const ul = (...items: Block[]): Block => ({ id: nextId(), type: "bullet_list", children: items });
export const ol = (...items: Block[]): Block => ({ id: nextId(), type: "ordered_list", children: items });
export const tasks = (...items: Block[]): Block => ({ id: nextId(), type: "task_list", children: items });
export const doc = (...blocks: Block[]): Doc => ({ blocks });

/** A 1×1 PNG. */
export const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
export const pngDataUrl = `data:image/png;base64,${pngBase64}`;
export const pngBytes = Uint8Array.from(atob(pngBase64), (c) => c.charCodeAt(0));
