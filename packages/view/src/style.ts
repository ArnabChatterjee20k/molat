const STYLE_ID = "molat-view-styles";

/** Base styles the view needs to behave: whitespace, off-screen rendering, selection and composition marks. */
const CSS = `
.molat-view { white-space: pre-wrap; overflow-wrap: break-word; outline: none; }
.molat-view > .molat-top { content-visibility: auto; contain-intrinsic-size: auto 1.5em; }
.molat-view [data-atom] { user-select: all; }
.molat-view .molat-selected { outline: 2px solid Highlight; }
.molat-view .molat-composition { text-decoration: underline; }
.molat-view ul[data-task-list] { list-style: none; }
`;

/** Adds the view's base styles to a document once. */
export function installStyles(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  doc.head.append(style);
}
