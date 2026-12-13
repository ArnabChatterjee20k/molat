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
.molat-view { --molat-view-comment-background: rgb(255 212 0 / 0.3); --molat-view-insertion-color: #176f31; --molat-view-insertion-background: rgb(23 111 49 / 0.08); --molat-view-deletion-color: #b42318; --molat-view-deletion-background: rgb(180 35 24 / 0.08); }
@media (prefers-color-scheme: dark) { .molat-view { --molat-view-comment-background: rgb(255 200 0 / 0.14); --molat-view-insertion-color: #6bdd79; --molat-view-insertion-background: rgb(107 221 121 / 0.12); --molat-view-deletion-color: #ffa89a; --molat-view-deletion-background: rgb(255 168 154 / 0.12); } }
.molat-view [data-mark="comment"] { background-color: var(--molat-comment-background, var(--molat-view-comment-background)); }
.molat-view ins[data-mark="insertion"] { color: var(--molat-insertion-color, var(--molat-view-insertion-color)); background-color: var(--molat-insertion-background, var(--molat-view-insertion-background)); text-decoration-line: underline; text-decoration-style: solid; text-decoration-thickness: 2px; text-underline-offset: 2px; }
.molat-view del[data-mark="deletion"] { color: var(--molat-deletion-color, var(--molat-view-deletion-color)); background-color: var(--molat-deletion-background, var(--molat-view-deletion-background)); text-decoration-line: line-through; text-decoration-thickness: 2px; }
.molat-view ins[data-mark="insertion"] del[data-mark="deletion"], .molat-view del[data-mark="deletion"] ins[data-mark="insertion"] { text-decoration-line: underline line-through; }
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
