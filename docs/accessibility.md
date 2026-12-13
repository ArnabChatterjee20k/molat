# Accessibility

What the Molat editor and its elements expose to assistive technology, the keys they answer to, and how
we check both. Tracking issue: #93.

## Roles, names and states

| Part | Role and name | States and relations | Set by |
| --- | --- | --- | --- |
| Editing surface (`@molat/view`) | `textbox`, `aria-multiline="true"`; name it with `aria-label` or `aria-labelledby` on the element you mount into | Focusable (`contenteditable`, or `tabindex="0"` with EditContext). The role is taken off again when the view is destroyed. There is no read-only mode yet, so no `aria-readonly` (#280). | `mountView` |
| `<molat-editor>` text box | Named by `aria-label` or `aria-labelledby` set on `<molat-editor>`; `aria-describedby` is copied too. With no name from the page (an empty or blank `aria-label` or `aria-labelledby` counts as none) it is named "Editor". | Kept in step when the attributes change. | `<molat-editor>` |
| Unknown-content notice | `status` paragraph (`.molat-unknown-notice`) below the text box | Says once that the document holds content this editor can't display and keeps unchanged; written only when that changes. | `<molat-editor>` |
| Formatting announcements | `status` region (`.molat-format-announcements`) after the text box (`aria-live="polite"`, `aria-atomic="true"`), visually hidden | See [Announcements](#announcements). | `<molat-editor>` |
| `<molat-toolbar>` | `toolbar`, named "Formatting" (or the element's `aria-label`) | One tab stop with roving focus. Mark and list toggles report `aria-pressed`; unavailable buttons report `aria-disabled` and stay reachable. Icons are `aria-hidden`; every icon-only button has an `aria-label`. | ui-sdk `ui-toolbar`, `ui-toggle` |
| Block type select | `combobox` named "Block type", controlling a `listbox` | Selected option, `aria-expanded`. | ui-sdk `ui-select` |
| `<molat-bubble-menu>` | `dialog` named "Text formatting", holding a `toolbar` of the same name | Opens without taking focus, so focus stays in the text. | ui-sdk `ui-popover`, `ui-toolbar` |
| `<molat-link-popover>` | `dialog` named "Link"; the field is named "Link address" | A refused address sets `aria-invalid` and `aria-describedby` on the field (announcement: #207). | ui-sdk `ui-popover` |
| `<molat-slash-menu>` | `listbox` named "Blocks" of `option`s | The text box keeps its `textbox` role, gets `aria-haspopup="listbox"` and, while open, `aria-controls` the list; after an arrow key `aria-activedescendant` names the highlighted option. Counts are read from a polite status. | ui-sdk `ui-trigger-menu` |
| Slash menu value prompt | `dialog` named after the entry (such as "Image"); the field is named after what it asks for | Errors use `role="alert"` and `aria-describedby`. | `<molat-slash-menu>`, ui-sdk `ui-popover` |
| `<molat-presentation>` | `dialog` named "Presentation"; each slide a `group` with `aria-roledescription="slide"` | The slide position ("Slide 2 of 4: Title") is read from a polite status. | `<molat-presentation>` |

`packages/elements/test/accessibility.test.ts` and `packages/view/test/accessibility.test.ts` check this table.

## Announcements

`<molat-editor>` says when a formatting toggle changes the marks or the list at the selection: "Bold on",
"Italic off", "Bulleted list on", or several at once ("Bold off, Italic off", "Bulleted list off, Numbered
list on"). It speaks only while focus is in the text box, so:

- Mod+B, Mod+Shift+8 and the other mark and list shortcuts in the text box are announced, and so is a list
  made by typing `- ` or chosen from the slash menu.
- A toolbar button pressed with the pointer is announced, since focus stays in the text.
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
a list that turned on or off there is still announced. A list chosen from the slash menu also removes the
typed `/query`, which moves the caret. Marks stay quiet in that case, because pasting or typing over text can
change the marks at the caret without a toggle. Collaboration announcements (someone joined, someone is editing here) are #278.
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
| Mod+K | Opens the link popover for the selection (when the page has one for this editor) |
| Tab, Shift+Tab | Indent or outdent a list item; elsewhere Tab moves focus as usual |
| `# ` to `###### ` at the start of a block | Heading 1 to 6 |
| `- ` or `* `, `1. `, `[] ` | Bulleted, numbered or to-do list |
| ```` ``` ```` | Code block |
| `/` | Opens the slash menu |

The digits are the number-row keys, by position: Mod+Shift+8 is the key labelled 8 whatever character
the keyboard layout puts on it (`*` in US English, `(` in German, `8` in French). AltGr (Ctrl+Alt) with a
digit is left alone, so characters typed with it still type. Letters follow the keycap: on Dvorak, Mod+B
is the key labelled B. Accented Latin letters keep their label too, so on BÉPO, Neo2 or Turkish F, Ctrl+`à`
or Ctrl+`ç` is not Mod+Z or Mod+B. When the layout puts a letter of another script on the key (Russian `и`
where US has B, or Arabic `لا`), the letter at that position counts, so Mod+B, Mod+K and the rest work there too. Every toolbar and bubble-menu button names its
shortcut in its tooltip and in `aria-keyshortcuts`.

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
| A.3.5 | Text search in the editing view | ⬜ | |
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
