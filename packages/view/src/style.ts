const STYLE_ID = "molat-view-styles";

/** Base styles the view needs to behave: whitespace, off-screen rendering, selection and composition marks, read-only placeholders, quotes, tables. */
const CSS = `
.molat-view { white-space: pre-wrap; overflow-wrap: break-word; outline: none; }
.molat-view > .molat-top { content-visibility: auto; contain-intrinsic-size: auto 1.5em; }
.molat-view [data-atom] { user-select: all; }
.molat-view [data-atom="mention"] { padding: 0.05em 0.3em; border-radius: 0.35em; -webkit-box-decoration-break: clone; box-decoration-break: clone; unicode-bidi: isolate; color: var(--molat-mention-color, light-dark(#1b4bb8, #a9c4ff)); background-color: var(--molat-mention-background, light-dark(rgb(47 111 237 / 0.1), rgb(107 155 255 / 0.18))); }
.molat-view .molat-selected { outline: 2px solid Highlight; }
.molat-view .molat-composition { text-decoration: underline; }
.molat-view ul[data-task-list] { list-style: none; }
.molat-view li > [data-task-box] { float: inline-start; box-sizing: border-box; width: 1em; height: 1em; margin-block: calc((1lh - 1em) / 2) 0; margin-inline: -1.5em 0.5em; font-size: inherit; line-height: inherit; }
.molat-view [data-callout-tone] { --molat-callout-color: light-dark(#0b62c4, #7db4ff); position: relative; margin-block: 0.75em; padding-block: 0.75em; padding-inline: 2.75em 40px; border-radius: 8px; background-color: color-mix(in srgb, var(--molat-callout-color) 9%, transparent); }
.molat-view [data-callout-tone="tip"] { --molat-callout-color: light-dark(#176f31, #6bdd79); }
.molat-view [data-callout-tone="important"] { --molat-callout-color: light-dark(#7a3fc9, #c4a1ff); }
.molat-view [data-callout-tone="warning"] { --molat-callout-color: light-dark(#8a5700, #f0b84a); }
.molat-view [data-callout-tone="caution"] { --molat-callout-color: light-dark(#b42318, #ffa89a); }
.molat-view .molat-callout-icon { position: absolute; inset-inline-start: 0.875em; top: 0.75em; display: flex; align-items: center; height: 1lh; color: var(--molat-callout-color); user-select: none; cursor: default; }
.molat-view .molat-callout-icon svg { width: 1.25em; height: 1.25em; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.molat-view [data-callout-tone] > div > :first-child { margin-block-start: 0; }
.molat-view [data-callout-tone] > div > :last-child { margin-block-end: 0; }
.molat-view .molat-math { cursor: default; border-radius: 3px; white-space: normal; }
.molat-view .molat-math-block { box-sizing: border-box; min-height: 1.6em; align-content: center; margin-block: 0.75em; padding: 0.25em 0.5em; overflow-x: auto; overflow-y: hidden; text-align: center; white-space: normal; cursor: default; border-radius: 4px; }
.molat-view :is(.molat-math, .molat-math-block):hover { background-color: color-mix(in srgb, currentColor 6%, transparent); }
.molat-view .molat-math-source { font-family: ui-monospace, monospace; font-size: 0.875em; white-space: pre-wrap; }
.molat-view .molat-math-blank { display: inline-block; box-sizing: border-box; max-width: 100%; overflow: hidden; vertical-align: bottom; white-space: nowrap; text-overflow: ellipsis; opacity: 0; }
.molat-view .molat-math-blank.molat-math-slow { width: auto !important; height: auto !important; white-space: pre-wrap; opacity: 1; }
@media print { .molat-view .molat-math-blank { opacity: 1; } }
.molat-view .molat-math-block > .molat-math-blank { display: block; font-size: 1em; }
.molat-view .molat-math-source[data-problem] { text-decoration: underline dotted color-mix(in srgb, currentColor 60%, transparent); text-underline-offset: 0.25em; }
.molat-view .molat-math-note { font-size: 0.8125em; color: var(--molat-text-muted, inherit); }
.molat-formula mtd[columnalign="left"] { text-align: left; }
.molat-formula mtd[columnalign="right"] { text-align: right; }
.molat-formula mtable[columnspacing] > mtr > mtd { padding-inline: 0; }
.molat-formula mtable[columnspacing] > mtr > mtd:nth-child(2n + 3) { padding-inline-start: 2em; }
.molat-formula menclose { border: 1px solid; padding: 0.2em 0.3em; }
.molat-view .molat-file svg { width: 1.25em; height: 1.25em; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
.molat-view [data-type="toggle"] { --molat-toggle-title-size: 1; position: relative; margin-block: 0.75em; padding-inline-start: 1.5em; }
.molat-view [data-type="toggle"]:has(> div > h1:first-child) { --molat-toggle-title-size: 2; }
.molat-view [data-type="toggle"]:has(> div > h2:first-child) { --molat-toggle-title-size: 1.5; }
.molat-view [data-type="toggle"]:has(> div > h3:first-child) { --molat-toggle-title-size: 1.17; }
.molat-view [data-type="toggle"] > div > :first-child { margin-block-start: 0; }
.molat-view [data-type="toggle"] > div > :last-child, .molat-view [data-toggle-open="false"] > div > :first-child { margin-block-end: 0; }
.molat-view [data-toggle-open="false"] > div > :not(:first-child) { display: none; }
.molat-view .molat-toggle-button { position: absolute; inset-inline-start: -0.125em; top: 0; box-sizing: border-box; width: 1.5em; height: calc(1lh * var(--molat-toggle-title-size)); margin: 0; padding: 0; border: 0; border-radius: 4px; background: none; color: inherit; font: inherit; line-height: inherit; cursor: pointer; opacity: 0.7; user-select: none; }
.molat-view [data-toggle-open="false"]:has(> div > :not(:first-child)[data-suggested-change], > div > :not(:first-child) :is([data-suggested-change], ins, del)) > .molat-toggle-button::after { content: ""; position: absolute; inset-block-start: 0.1em; inset-inline-end: 0.1em; width: 0.375em; height: 0.375em; border-radius: 50%; background-color: var(--molat-insertion-color, var(--molat-view-insertion-color)); forced-color-adjust: none; }
.molat-view .molat-toggle-button:focus-visible { opacity: 1; outline: 2px solid Highlight; }
@media (hover: hover) { .molat-view .molat-toggle-button:hover { opacity: 1; background-color: color-mix(in srgb, currentColor 10%, transparent); } }
.molat-view .molat-toggle-button::before, .molat-view [data-type="toggle"]:not([data-toggle-open])::before { content: ""; position: absolute; width: 0.5em; height: 0.6em; background-color: currentColor; clip-path: polygon(0 0, 100% 50%, 0 100%); forced-color-adjust: none; }
.molat-view .molat-toggle-button::before { inset: 0; margin: auto; }
@media (pointer: coarse) {
.molat-view li > [data-task-box] { position: relative; }
.molat-view li > [data-task-box]::after { content: ""; position: absolute; width: 40px; height: 40px; inset-inline-end: -0.5em; top: calc(50% - 20px); }
.molat-view [data-toggle-open] { margin-block: calc(0.75em - 8px); padding-block: 8px; padding-inline-start: 40px; }
.molat-view .molat-toggle-button { inset-inline-start: 0; width: 40px; height: calc(1lh * var(--molat-toggle-title-size) + 16px); }
.molat-view .molat-toggle-button::before { margin-inline-end: 0.625em; }
.molat-view [data-toggle-open="false"] > .molat-toggle-button::after { margin-block-start: 8px; }
}
.molat-view [data-type="toggle"]:not([data-toggle-open])::before { inset-inline-start: 0.375em; top: calc((1lh * var(--molat-toggle-title-size) - 0.6em) / 2); }
.molat-view [data-toggle-open="true"] > .molat-toggle-button::before, .molat-view [data-type="toggle"]:not([data-toggle-open])::before { transform: rotate(90deg); }
.molat-view pre[data-type="code_block"] { white-space: pre-wrap; padding: 1em; border-radius: 8px; background-color: color-mix(in srgb, currentColor 5%, transparent); }
::highlight(molat-code-comment) { color: var(--molat-code-comment, light-dark(#5c6370, #a9b0bd)); }
::highlight(molat-code-keyword) { color: var(--molat-code-keyword, light-dark(#8a2bb0, #d6a5ff)); }
::highlight(molat-code-string) { color: var(--molat-code-string, light-dark(#1a6632, #8fdc9a)); }
::highlight(molat-code-constant) { color: var(--molat-code-constant, light-dark(#8f4300, #f5b56b)); }
::highlight(molat-code-function) { color: var(--molat-code-function, light-dark(#1b50b8, #8ab8ff)); }
::highlight(molat-code-type) { color: var(--molat-code-type, light-dark(#0a6070, #6fd3e0)); }
::highlight(molat-code-property) { color: var(--molat-code-property, light-dark(#a02a4b, #f5a3b5)); }
.molat-view .molat-contents { margin-block: 0.75em; padding: 0.5em 40px 0.5em 0.5em; border-radius: 8px; background-color: color-mix(in srgb, currentColor 5%, transparent); white-space: normal; cursor: default; }
.molat-view .molat-contents.molat-selected ::selection { color: inherit; background-color: transparent; }
.molat-view .molat-contents ul { margin: 0; padding: 0; list-style: none; }
.molat-view .molat-contents li { margin: 0; padding-inline-start: calc(var(--molat-contents-indent, 0) * 1.25em); }
.molat-view .molat-contents p { margin: 0; padding: 0.125em 0.375em; color: color-mix(in srgb, currentColor 65%, transparent); }
.molat-view .molat-contents-entry { display: inline-block; padding: 0.125em 0.375em; border-radius: 4px; color: inherit; text-decoration: none; }
.molat-view .molat-contents-entry[role] { cursor: pointer; }
.molat-view .molat-contents-entry[role]:focus-visible { outline: 2px solid Highlight; outline-offset: -2px; }
@media (hover: hover) { .molat-view .molat-contents-entry[role]:hover { text-decoration: underline; } }
.molat-view :is(h1, h2, h3, h4, h5, h6) { scroll-margin-block-start: var(--molat-heading-scroll-margin, 4.5rem); }
.molat-view [data-type="column_layout"] { container-type: inline-size; margin-block: 0.75em; }
.molat-view [data-type="column_layout"] > div { display: grid; gap: 1em 1.5em; }
@container (min-width: 26em) { .molat-view [data-type="column_layout"] > div:has(> :nth-child(2):last-child), .molat-view [data-type="column_layout"] > div:has(> :nth-child(4)) { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@container (min-width: 32em) { .molat-view [data-type="column_layout"] > div:has(> :nth-child(3):last-child) { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@container (min-width: 44em) { .molat-view [data-type="column_layout"] > div:has(> :nth-child(4)) { grid-template-columns: none; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); } }
.molat-view [data-type="layout_column"] { min-width: 0; padding-block-end: 0.25em; }
.molat-view:focus-within [data-type="layout_column"] { box-shadow: inset 0 -1px color-mix(in srgb, currentColor 20%, transparent); }
.molat-view [data-type="layout_column"] > :first-child { margin-block-start: 0; }
.molat-view [data-type="layout_column"] > :last-child { margin-block-end: 0; }
.molat-view [data-molat-unknown] { color: var(--molat-text-muted, inherit); border: 1px dashed currentColor; border-radius: 4px; cursor: default; }
.molat-view div[data-molat-unknown] { margin: 0.25em 0; padding: 0.25em 0.5em; }
.molat-view .molat-unknown-type { font-size: 0.85em; }
.molat-view .molat-unknown-text { display: block; }
.molat-view .molat-unknown-atom { padding: 0 0.25em; font-size: 0.85em; }
.molat-view .molat-table { overflow-x: auto; }
:where(.molat-view blockquote) { margin-inline: 0; padding-inline-start: 1em; border-inline-start: 3px solid color-mix(in srgb, currentColor 25%, transparent); }
.molat-view .molat-table > table { border-collapse: collapse; }
.molat-view .molat-table :is(td, th) { border: 1px solid color-mix(in srgb, currentColor 30%, transparent); padding: 0.25em 0.5em; min-width: 2em; vertical-align: top; }
/* Room to type in an empty cell. Not on a slide, on paper or for a reader, where a wide table would be cut off. */
@media screen { .molat-view[role="textbox"]:not([aria-readonly]) .molat-table col:not([style*="width"]) { min-width: 5.5em; } }
.molat-view .molat-table th { font-weight: 600; text-align: start; background-color: color-mix(in srgb, currentColor 7%, transparent); }
.molat-view .molat-table [hidden] { display: none !important; }
.molat-view[role="textbox"]:not([aria-readonly]) .molat-table [data-molat-gap] { cursor: text; }
.molat-view .molat-table [data-molat-gap] { background: repeating-linear-gradient(135deg, transparent 0 6px, color-mix(in srgb, currentColor 8%, transparent) 6px 7px); }
.molat-view .molat-table :is(td, th).molat-selected { outline: none; background-color: color-mix(in srgb, Highlight 25%, transparent); }
.molat-view { --molat-view-comment-background: light-dark(rgb(255 212 0 / 0.3), rgb(255 200 0 / 0.14)); --molat-view-insertion-color: light-dark(#176f31, #6bdd79); --molat-view-insertion-background: light-dark(rgb(23 111 49 / 0.05), rgb(107 221 121 / 0.08)); --molat-view-deletion-color: light-dark(#b42318, #ffa89a); --molat-view-deletion-background: light-dark(rgb(180 35 24 / 0.05), rgb(255 168 154 / 0.08)); }
.molat-view [data-mark="comment"] { background-color: var(--molat-comment-background, var(--molat-view-comment-background)); }
.molat-view ins[data-mark="insertion"] { color: var(--molat-insertion-color, var(--molat-view-insertion-color)); background-color: var(--molat-insertion-background, var(--molat-view-insertion-background)); text-decoration-line: underline; text-decoration-style: solid; text-decoration-thickness: 2px; text-underline-offset: 2px; }
.molat-view del[data-mark="deletion"] { color: var(--molat-deletion-color, var(--molat-view-deletion-color)); background-color: var(--molat-deletion-background, var(--molat-view-deletion-background)); text-decoration-line: line-through; text-decoration-thickness: 2px; }
.molat-view ins[data-mark="insertion"] del[data-mark="deletion"], .molat-view del[data-mark="deletion"] ins[data-mark="insertion"] { text-decoration-line: underline line-through; }
.molat-view [data-suggested-change] { --molat-suggested-color: var(--molat-insertion-color, var(--molat-view-insertion-color)); --molat-suggested-bar: -10px; position: relative; overflow-clip-margin: 2em; }
.molat-view [data-suggested-change="remove"] { --molat-suggested-color: var(--molat-deletion-color, var(--molat-view-deletion-color)); color: var(--molat-suggested-color); background-color: var(--molat-deletion-background, var(--molat-view-deletion-background)); text-decoration-line: line-through; text-decoration-thickness: 2px; }
.molat-view [data-suggested-change="remove"]:is(figure, [contenteditable="false"]) > * { opacity: 0.5; }
.molat-view hr:is([data-suggested-change="insert"], [data-suggested-change="move"]) { border-color: var(--molat-suggested-color); }
.molat-view hr[data-suggested-change="remove"] { border: 0; border-top: 2px dashed var(--molat-suggested-color); background: none; }
.molat-view [data-suggested-change]:is([data-suggested-change="insert"], [data-suggested-change="remove"], [data-suggested-change="move"]):not(tr, col, hr, .molat-table)::before { content: ""; position: absolute; inset-block: 0; inset-inline-start: var(--molat-suggested-bar); width: 3px; border-radius: 2px; background-color: var(--molat-suggested-color); pointer-events: none; }
.molat-view li[data-suggested-change] { --molat-suggested-bar: -2.2em; }
.molat-view :is(.molat-table, tr):is([data-suggested-change="insert"], [data-suggested-change="remove"], [data-suggested-change="move"]) { box-shadow: -3px 0 0 var(--molat-suggested-color); }
.molat-view :is([data-suggested-change="split"], [data-suggested-change="join"])::before { content: "\\b6"; margin-inline-end: 0.2em; color: var(--molat-suggested-color); font-weight: 400; pointer-events: none; }
.molat-view [data-suggested-change="join"] { --molat-suggested-color: var(--molat-deletion-color, var(--molat-view-deletion-color)); }
.molat-view [data-suggested-change="join"]::before { text-decoration: line-through 2px; }
.molat-view pre:is([data-suggested-change="split"], [data-suggested-change="join"])::before { display: block; }
.molat-view :is([data-suggested-change="set"], [data-suggested-change="move"][data-suggested-from]):not(tr, col)::after { content: attr(data-suggested-from); margin-inline-start: 0.75em; padding: 0.1em 0.5em; border: 1px solid currentColor; border-radius: 4px; color: var(--molat-suggested-color); font: 500 12px/1.4 var(--molat-font, system-ui, sans-serif); white-space: nowrap; vertical-align: middle; pointer-events: none; }
.molat-view li[data-suggested-from]:has(> [data-task-box])::after { position: absolute; inset-inline-end: 0; top: 0; max-width: 10em; overflow: hidden; text-overflow: ellipsis; }
.molat-view li[data-suggested-from] > [data-task-box] + div { margin-inline-end: 8.5em; }
.molat-view [data-suggested-change="set"]:has(> [data-molat-filler], > code > [data-molat-filler])::after { position: absolute; inset-inline-start: 0; top: 50%; transform: translateY(-50%); }
.molat-view [data-suggested-change="moved"] { min-height: 1.4em; outline: 1px dashed color-mix(in srgb, currentColor 35%, transparent); outline-offset: 2px; border-radius: 4px; }
.molat-view [data-suggested-change="moved"]:is(:empty, :has(> [data-molat-filler], > :only-child > [data-molat-filler]))::after { content: "Moved from here"; position: absolute; inset-inline-start: 0.5em; top: 50%; transform: translateY(-50%); color: color-mix(in srgb, currentColor 65%, transparent); font: 500 12px/1.4 var(--molat-font, system-ui, sans-serif); white-space: nowrap; pointer-events: none; }
::highlight(molat-found) { background-color: #ffdf6b; color: #1c1c1e; }
::highlight(molat-found-current) { background-color: #ff9a3d; color: #1c1c1e; }
.molat-view.molat-blocks-selected { caret-color: transparent; }
.molat-view.molat-blocks-selected :is(input, textarea, [contenteditable=""], [contenteditable="true"]) { caret-color: auto; }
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
