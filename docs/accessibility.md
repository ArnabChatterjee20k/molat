# Accessibility

What the Molat editor and its elements expose to assistive technology, the keys they answer to, and how
we check both. Tracking issue: #93.

## Roles, names and states

| Part | Role and name | States and relations | Set by |
| --- | --- | --- | --- |
| Editing surface (`@molat/view`) | `textbox`, `aria-multiline="true"`; name it with `aria-label` or `aria-labelledby` on the element you mount into | Focusable (`contenteditable`, or `tabindex="0"` with EditContext). The role is taken off again when the view is destroyed. Read-only, it is a `textbox` with `aria-readonly="true"` and `tabindex="0"`, and not `contenteditable`; see [Read-only](#read-only). | `mountView` |
| `<molat-editor>` text box | Named by `aria-label` or `aria-labelledby` set on `<molat-editor>`; `aria-describedby` is copied too. With no name from the page (an empty or blank `aria-label` or `aria-labelledby` counts as none) it is named "Editor". | Kept in step when the attributes change. | `<molat-editor>` |
| Unknown-content notice | `status` paragraph (`.molat-unknown-notice`) below the text box | Says once that the document holds content this editor can't display and keeps unchanged; written only when that changes. | `<molat-editor>` |
| Refused-edit message | `status` region (`.molat-refused-edit`) after the text box | Says why a key, typing, a paste or a drop did nothing; empty when a key simply has nothing to do. Never takes focus. Goes on the next edit or caret move, on Escape and when focus leaves; a held key writes it once. | `<molat-editor>` |
| Paste notice | `status` paragraph (`.molat-paste-notice`) below the text box | Says when a paste was too large or complex to keep its formatting, or to go in at all, or can't go in where the selection is with no reason to give (the refused-edit message gives those); emptied by the next edit here. | `<molat-editor>` |
| Formatting announcements | `status` region (`.molat-format-announcements`) after the text box (`aria-live="polite"`, `aria-atomic="true"`), visually hidden | See [Announcements](#announcements). | `<molat-editor>` |
| `<molat-toolbar>` | `toolbar`, named "Formatting" (or the element's `aria-label`) | One tab stop with roving focus. Mark and list toggles report `aria-pressed`; unavailable buttons report `aria-disabled` and stay reachable. Icons are `aria-hidden`; every icon-only button has an `aria-label`. | ui-sdk `ui-toolbar`, `ui-toggle` |
| Block type select | `combobox` named "Block type", controlling a `listbox` | Selected option, `aria-expanded`. | ui-sdk `ui-select` |
| `<molat-bubble-menu>` | `dialog` named "Text formatting", holding a `toolbar` of the same name | Opens without taking focus, so focus stays in the text. | ui-sdk `ui-popover`, `ui-toolbar` |
| `<molat-find-bar>` | `search` named "Find in the document"; the fields are named "Find" and "Replace with" | The count ("2 of 5", "No results") and what a replacement did are polite statuses. | ui-sdk `ui-input`, `ui-button`, `ui-toggle` |
| `<molat-link-popover>` | `dialog` named "Link"; the field is named "Link address" | A refused address sets `aria-invalid` and `aria-describedby` on the field (announcement: #207). | ui-sdk `ui-popover` |
| `<molat-slash-menu>` | `listbox` named "Blocks" of `option`s | The text box keeps its `textbox` role, gets `aria-haspopup="listbox"` and, while open, `aria-controls` the list; after an arrow key `aria-activedescendant` names the highlighted option. Counts are read from a polite status. | ui-sdk `ui-trigger-menu` |
| `<molat-emoji-menu>` | `listbox` named "Emoji" of `option`s named by the emoji's name | As the slash menu. When both follow one text box, `aria-controls` names the list of the one that is open. Enter and Tab stay the editor's when nothing matches. | ui-sdk `ui-trigger-menu` |
| `<molat-mention-menu>` | `listbox` named "People" of `option`s named by the person's name | As the emoji menu. Pictures are decorative. | ui-sdk `ui-trigger-menu` |
| Slash menu value prompt | `dialog` named after the entry (such as "Image"); the field is named after what it asks for | Errors use `role="alert"` and `aria-describedby`. | `<molat-slash-menu>`, ui-sdk `ui-popover` |
| Tables (`@molat/view`) | Native `table` with `caption`; header cells are `th`, with `scope="col"` in a header row and `scope="row"` in a header column | Merged cells carry `colspan`/`rowspan`. An empty slot (left by two people inserting a row and a column at once) is an empty, non-editable cell until someone clicks it or goes to it with Tab, which makes it a cell to type in. Selected cells are marked `.molat-selected`. | `mountView`, `renderReadOnly` |
| `<molat-presentation>` | `dialog` named "Presentation"; each slide a `group` with `aria-roledescription="slide"` | The slide position ("Slide 2 of 4: Title") is read from a polite status. | `<molat-presentation>` |

`packages/elements/test/accessibility.test.ts` and `packages/view/test/accessibility.test.ts` check this table.

## Announcements

`<molat-editor>` says when a formatting toggle changes the marks, the list or the quote at the selection:
"Bold on", "Italic off", "Bulleted list on", "Quote on", or several at once ("Bold off, Italic off",
"Bulleted list off, Numbered list on"). It speaks only while focus is in the text box, so:

- Mod+B, Mod+Shift+8 and the other mark and list shortcuts in the text box are announced, and so is a list
  made by typing `- `. A list or Quote chosen from the slash menu is announced too.
- A toolbar button pressed with the pointer (a mark, a list, Quote, Undo or Redo) is announced: the toolbar
  gives the text focus back before it runs the command.
- A toolbar toggle pressed with Enter or Space keeps focus, and the screen reader reads its new pressed state
  itself, so the live region stays quiet rather than say it twice.

The comparison is of the marks at the selection before and after a change with the selection unchanged, so
two more cases are announced too:

- Undo and redo of a toggle: "Bold off" after undoing Mod+B over a range, "Bold on" after redoing it.
- Mod+B at a caret, then Forward Delete: "Bold off". The bold set for the next typed text is dropped by the
  edit, and the caret didn't move.

Each says the marks as they now are. The unknown-content notice is a separate status that speaks only when the
document starts or stops holding unknown content, so a toggle is said once, by this region.

Nothing is announced when the selection moves (the marks there were not toggled), or for changes from
collaborators or agents. One exception: when your own edit moves the caret but leaves it in the same block,
a list or quote that turned on or off there is still announced. A list or Quote chosen from the slash menu also
removes the typed `/query`, which moves the caret. Marks stay quiet in that case, because pasting or typing over
text can change the marks at the caret without a toggle. Collaboration announcements (someone joined, someone is editing here) are #278.
Pages that mount the view with `mountView` alone don't get these announcements; the playground's demo page uses
`<molat-editor>`, so its editors are named and announce (`apps/playground/e2e/accessibility.spec.ts`).

## Keyboard map

Mod is Cmd on macOS and Ctrl elsewhere.

### In the text

| Keys | Does |
| --- | --- |
| Mod+B | Bold |
| Mod+I | Italic |
| Mod+U | Underline |
| Mod+Shift+X | Strikethrough |
| Mod+E | Code |
| Mod+Z | Undo |
| Mod+Shift+Z, Mod+Y | Redo |
| Mod+Shift+8 | Bulleted list (again: back to a paragraph) |
| Mod+Shift+7 | Numbered list |
| Mod+Shift+9 | To-do list |
| Mod+Enter | Ticks or unticks the to-do item the caret is in, or all the selected ones. In a toggle: opens or closes it. Anywhere else: Enter |
| Mod+K | Opens the link popover for the selection (when the page has one for this editor) |
| Mod+F | Opens the [find bar](#find-bar) (when the page has one for this editor), with the selected text to find |
| Mod+Alt+F | Opens the find bar with the replace field |
| Mod+G or F3, with Shift for the one before | Opens the find bar with what it last looked for, at the match after the caret |
| Tab, Shift+Tab | Indent or outdent a list item; in a table, see [Tables](#tables); elsewhere Tab moves focus as usual. In suggestion mode, a list item that can't be suggested to move stays where it is, the focus stays in the text, and the refused-edit message says why |
| `# ` to `###### ` at the start of a block | Heading 1 to 6 |
| `- ` or `* `, `1. `, `[] ` | Bulleted, numbered or to-do list |
| `> ` | Quote |
| ```` ``` ```` | Code block |
| Alt+F10 in a code block | Opens the list of languages (when the page has a `<molat-block-menu>` for this editor). Type part of a name, or a short name such as `js`, then Enter; Escape goes back to the text |
| `/` | Opens the slash menu |
| `@` | Opens the list of people (when the page has a mention menu with `people` for this editor) |
| `:` and two letters | Opens the emoji menu (when the page has one for this editor); `:name:` written in full becomes the emoji |

A click on a to-do item's box ticks it too, and leaves the focus and the caret where they are. The boxes are named
"Done" and are not Tab stops. In suggestion mode a tick is a suggestion; ticking the item again takes it back. When someone else already
suggested a change to the item, Mod+Enter and a click change nothing, and the refused-edit message says why.

### Columns

| Keys | Does |
| --- | --- |
| ArrowRight at the end of a column, ArrowLeft at its start | The next or previous column; past the last or first one, the text after or before the columns |
| ArrowDown on a column's last line, ArrowUp on its first | The column shown below or above when they are stacked, else the text after or before the columns |
| Tab | As anywhere else: indents a list item, or moves focus |
| Enter on an empty last line of the last column | Goes on below the columns |
| Backspace at a column's start, Delete at its end | Nothing: text never joins another column. In columns with nothing written in them, Backspace takes the columns away. |

The button above the columns opens "Column options": how many there are, or "Remove columns, keep text". Alt+F10 reaches it from the text.

The digits are the number-row keys, by position: Mod+Shift+8 is the key labelled 8 whatever character
the keyboard layout puts on it (`*` in US English, `(` in German, `8` in French). AltGr (Ctrl+Alt) with a
digit is left alone, so characters typed with it still type. Letters follow the keycap: on Dvorak, Mod+B
is the key labelled B. Accented Latin letters keep their label too, so on BÉPO, Neo2 or Turkish F, Ctrl+`à`
or Ctrl+`ç` is not Mod+Z or Mod+B. When the layout puts a letter of another script on the key (Russian `и`
where US has B, or Arabic `لا`), the letter at that position counts, so Mod+B, Mod+K and the rest work there too. Every toolbar and bubble-menu button names its
shortcut in its tooltip and in `aria-keyshortcuts`.

### Tables

| Keys | Does |
| --- | --- |
| Tab | Next cell, in reading order (left to right, then the next row), with its text selected. An empty slot becomes a cell to type in; in suggestion mode it is passed over. From the caption: the first cell. In a list inside a cell: indent the item when it can be indented. |
| Tab in the last cell | Adds a row below and goes to its first cell |
| Shift+Tab | Previous cell, with its text selected, an empty slot as with Tab; from the first cell, the caption. In a list inside a cell: outdent the item when it can be. |
| Shift+Tab in the first cell of a table without a caption | Moves focus out of the editor, as Shift+Tab does elsewhere |
| ArrowRight at the end of a cell, ArrowLeft at its start | The next or previous cell (caret at its start or end); past the last cell or before the caption, the text after or before the table. Swapped in right-to-left text. |
| ArrowDown on a cell's last line, ArrowUp on its first | The cell below or above, under the caret when the cell spans columns (caret at its start going down, its end going up); past the last row, the text after the table; above the first row, the caption, else the text before the table |
| Other arrows | Move the caret within the cell |
| Shift+arrow across a cell's edge, or dragging from one cell to another | Selects whole cells: the rectangle between the two, grown over merged cells it cuts |
| Shift+arrow with cells selected | Grows or shrinks the selection by one cell; it stops at the table's edge |
| Arrow with cells selected | Puts the caret in the cell the selection reached last: at its start for Left and Up, its end for Right and Down |
| Backspace, Delete with cells selected | Empties the selected cells; the table keeps its shape |
| Mod+A in a cell | Selects the cell's text; again, the whole document |
| Escape in a cell | Selects the cell (then Shift+arrows grow the selection). With a popup open, such as the slash menu, Escape closes the popup instead. |
| Enter in a cell | Starts a new paragraph in the same cell |
| Backspace at a cell's start | Joins the paragraph to the one before it in the cell; at the first one, nothing: text never joins another cell |
| Any of these moving into a cell with no text (only an image or a rule) | Selects what the cell holds; the next Tab or arrow moves on from it |

Keys an app binds itself with the view's `keymap` option win over these. Merged cells, header rows and columns
and the caption are changed from the table menu (Alt+F10), or through commands (`mergeCells`, `toggleHeaderRow`, `toggleCaption`, …).

### Images, videos, sounds and files

| Keys | Does |
| --- | --- |
| Arrow at the edge of the text beside an image or a table of contents | Selects it. The next arrow goes on to the text on its other side |
| Arrow at the edge of the text beside a video, a sound or a file | Selects it, as an image |
| Tab with a table of contents selected | Goes to its first line. Arrow Down and Up, Home and End move between lines, Enter goes to the heading, Escape back to the text. Read-only, each table of contents is one Tab stop |
| Alt+F10 with a table of contents selected | Opens its options: how deep its headings go, Remove |
| Alt+F10 with an image selected | Opens its options: alignment, caption, alt text, Resize, Replace, Remove |
| Alt+F10 with one of the others selected | Opens its options: Play or pause (or Download and Rename for a file), caption, Replace, Remove |
| Arrows on the "Image width" slider (Resize focuses it) | 10 px narrower or wider; with Shift, 50 px. Home and End: the narrowest, and the width of the text |
| Enter, Escape on the slider | Saves the width, or takes it back, and returns to the text |
| Enter, Escape in the caption | Saves the caption and returns to the text |
| Enter, Escape in the alt text or file name field | Saves the text, or leaves it as it was, and returns to the text |

### Read-only

`<molat-editor readonly>` (property `readOnly`), or `mountView` with `readOnly: true` and `view.setReadOnly()`, shows
text that people can read, select and copy but not change. It can be switched at any time; the selection and the
focus stay. Typing, paste, cut, drop, undo, ticking to-do items and the formatting shortcuts do nothing, and so do keys the app binds with
the view's `keymap` option.

| Keys | Does |
| --- | --- |
| Tab, Shift+Tab | The next or previous link or control in the text, then out of it; in a table too |
| Enter on a link | Opens it, as a click does |
| Mod+A | Selects the text (in a table cell, the cell's text first) |
| Shift+arrow | Selects from the last caret or selection |
| Arrow, Page Up, Page Down, Home, End | Scroll: no caret is shown, as in any text on a page |

The toolbar, the slash and table menus and the suggestion buttons for the editor are disabled or closed, the bubble
menu doesn't open, and the link preview only offers Open link. New comments can't be added; existing threads can be
read and answered.

Only what people do in the editor is refused. Changes made through the controller are applied and shown: edits from
collaborators and agents, and any command the app itself runs (`controller.run`, `controller.apply`). An app that
adds its own buttons decides for them what read-only means. It is a mode of the editor, not access control: a
server must still check who may write.

### Find bar

The keys work in the bar; those that step through the matches also work in the text while the bar is open.

| Keys | Does |
| --- | --- |
| Enter, Shift+Enter in the Find field | The next match, or the one before it (around at the document's ends) |
| Mod+G or F3, with Shift for the one before | The same, from anywhere in the bar or the text |
| Enter in the Replace field | Replaces the match and goes to the next one |
| Mod+F | Back to the Find field |
| Mod+Alt+F | To the Replace field, showing it |
| Escape | Closes the bar; the focus goes to the text, with the match selected |

### Slash menu

| Keys | Does |
| --- | --- |
| ArrowDown, ArrowUp | Move the highlight; the caret stays in the text |
| Enter, Tab | Choose the highlighted block |
| Escape | Close the list and keep the typed text |
| Ctrl+Space | Reopen a dismissed list |

### Toolbar and bubble menu

| Keys | Does |
| --- | --- |
| Tab | Enter the toolbar on its first enabled control, or on the one used last; Tab again leaves it |
| ArrowRight, ArrowLeft | Move between controls (wraps) |
| Home, End | First or last control |
| Enter, Space | Press a button or toggle, or open the block type list |

The bubble menu can't be reached from the keyboard yet (#41).

### Link popover and prompts

| Keys | Does |
| --- | --- |
| Enter | Apply |
| Escape | Close and return to the text |

## Manual screen reader test matrix

Run before each release, and fill in one row per scenario: ✅ works, ⚠️ works with a problem (link an
issue), ❌ broken (link an issue). Note the browser and screen reader versions at the top of each run.

Run: _date_ · tester: _name_ · Molat commit: _sha_

| # | Scenario | Expected | NVDA + Firefox (Windows) | NVDA + Chrome (Windows) | VoiceOver + Safari (macOS) | VoiceOver + Safari (iOS) |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Tab into the editor | "Editor, edit, multi-line" (or the page's label), then the text at the caret | | | | |
| 2 | Arrow through a paragraph, a heading and a list | Each line read; headings and list items identified | | | | |
| 3 | Select a word, press Mod+B | "Bold on" | | | | |
| 4 | Press Mod+B again | "Bold off" | | | | |
| 5 | Caret in plain text, Mod+I, type a word | "Italic on"; the typed word is italic | | | | |
| 6 | Tab to the toolbar, arrow to Bold, press Space | "Bold, toggle button, pressed" (said once) | | | | |
| 7 | Toolbar: arrow to Block type, Enter, choose Heading 2 | List read with the current type selected; block becomes a heading | | | | |
| 8 | Type `/`, arrow down twice, Enter | Count of blocks read; each highlighted option read; block changes | | | | |
| 9 | Type `/zzz` | "No matching blocks" read | | | | |
| 10 | Toolbar: Link, type an address, Enter | Dialog "Link" and field "Link address" read; link applied; focus back in the text | | | | |
| 11 | Link popover: enter `javascript:alert(1)` | The error is read (#207) | | | | |
| 12 | Undo and redo with the keyboard | Text changes are read | | | | |
| 13 | Two people editing (playground, two windows) | Typing isn't interrupted by the other person's edits | | | | |
| 14 | Present, then arrow through slides | "Slide 2 of 4: …" read on each change | | | | |
| 15 | In a table, Tab through the cells and arrow down a column | Each cell read with its column header; a merged cell read once | | | | |

A scripted version of the first rows, run per release, is tracked in #277.

## ATAG 2.0 checklist outline

[ATAG 2.0](https://www.w3.org/TR/ATAG20/) covers both the editor's own interface (Part A) and how it helps
authors make accessible content (Part B). Status: ⬜ not assessed, 🟨 partly met, ✅ met. Fill in the notes
with evidence (a test, a PR) or an issue.

### Part A: the authoring interface is accessible

| Guideline | What it asks | Status | Notes |
| --- | --- | --- | --- |
| A.1.1 | The editor's interface meets WCAG 2.x (Level AA target) | 🟨 | Roles and names above; axe in CI is pending (#275) |
| A.1.2 | It works with platform accessibility services | 🟨 | Native roles through the DOM; see the manual matrix |
| A.2.1 | Editing views make content perceivable (alternatives shown, e.g. image alt text) | ⬜ | |
| A.2.2 | Text formatting is perceivable in the editing view, not only by colour or style | 🟨 | Formatting announcements; toggle pressed states |
| A.3.1 | Everything works from the keyboard | 🟨 | Toolbar, slash menu, popovers; bubble menu pending (#41); toolbar shortcuts bound and named with `aria-keyshortcuts` (#276) |
| A.3.2 | Enough time | ⬜ | No time limits known |
| A.3.3 | No flashing | ✅ | Only `transform` and `opacity` transitions; none on keyboard-opened UI |
| A.3.4 | Navigation by structure (headings, blocks) | ⬜ | |
| A.3.5 | Text search in the editing view | ✅ | `<molat-find-bar>`: in document order, with match case and whole word |
| A.3.6 | Preferences are kept (e.g. reduced motion) | 🟨 | `prefers-reduced-motion` honoured |
| A.3.7 | Previews are accessible (presentation mode) | 🟨 | Slide status announcements |
| A.4.1 | Mistakes can be undone and are hard to make | 🟨 | Undo and redo; refused input explained |
| A.4.2 | The interface is documented, including accessibility features | 🟨 | This page |

### Part B: authors are helped to make accessible content

| Guideline | What it asks | Status | Notes |
| --- | --- | --- | --- |
| B.1.1 | Automatic output (Markdown, HTML, exports) is accessible | ⬜ | |
| B.1.2 | Conversions keep accessibility information (headings, alt text, list structure) | ⬜ | |
| B.2.1 | Authors can produce accessible content | ⬜ | |
| B.2.2 | Authors are guided toward it (e.g. alt text on images, heading order) | ⬜ | |
| B.2.3 | Text alternatives for images and media can be managed | ⬜ | |
| B.2.4 | Templates and pre-made content are accessible | ⬜ | |
| B.2.5 | Pre-authored content (examples, slash menu entries) is accessible | ⬜ | |
| B.3.1 | Checking: authors can find accessibility problems | ⬜ | |
| B.3.2 | Repair: authors are helped to fix them | ⬜ | |
| B.4.1 | Accessibility features are on by default and easy to find | ⬜ | |
| B.4.2 | Documentation shows accessible authoring | ⬜ | |
