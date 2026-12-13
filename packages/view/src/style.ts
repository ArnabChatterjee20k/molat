const STYLE_ID = "molat-view-styles";

/** Base styles the view needs to behave: whitespace, off-screen rendering, selection and composition marks, read-only placeholders, tables. */
const CSS = `
.molat-view { white-space: pre-wrap; overflow-wrap: break-word; outline: none; }
.molat-view > .molat-top { content-visibility: auto; contain-intrinsic-size: auto 1.5em; }
.molat-view [data-atom] { user-select: all; }
.molat-view .molat-selected { outline: 2px solid Highlight; }
.molat-view .molat-composition { text-decoration: underline; }
.molat-view ul[data-task-list] { list-style: none; }
.molat-view [data-molat-unknown] { color: var(--molat-text-muted, inherit); border: 1px dashed currentColor; border-radius: 4px; cursor: default; }
.molat-view div[data-molat-unknown] { margin: 0.25em 0; padding: 0.25em 0.5em; }
.molat-view .molat-unknown-type { font-size: 0.85em; }
.molat-view .molat-unknown-text { display: block; }
.molat-view .molat-unknown-atom { padding: 0 0.25em; font-size: 0.85em; }
.molat-view .molat-table { overflow-x: auto; }
.molat-view .molat-table > table { border-collapse: collapse; }
.molat-view .molat-table :is(td, th) { border: 1px solid color-mix(in srgb, currentColor 30%, transparent); padding: 0.25em 0.5em; min-width: 2em; vertical-align: top; }
.molat-view .molat-table th { font-weight: 600; text-align: start; }
.molat-view .molat-table [hidden] { display: none !important; }
.molat-view .molat-table [data-molat-gap] { background: repeating-linear-gradient(135deg, transparent 0 6px, color-mix(in srgb, currentColor 8%, transparent) 6px 7px); }
.molat-view .molat-table :is(td, th).molat-selected { outline: none; background-color: color-mix(in srgb, Highlight 25%, transparent); }
.molat-view.molat-cells-selected { caret-color: transparent; }
.molat-view.molat-cells-selected *::selection { background-color: transparent; }
`;

/** Adds the view's base styles to a document once. */
export function installStyles(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  doc.head.append(style);
}
