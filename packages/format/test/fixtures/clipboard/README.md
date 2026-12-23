# Clipboard captures

What real apps put on the clipboard, saved unchanged, and the Molat document each must become.
`clipboard-captures.test.ts` picks up every capture in this folder. The files in `../paste` are
different: they were written by hand from what is known of each app's markup.

Each capture is three files with one name:

- `<app>-<what>.html`: the HTML on the clipboard
- `<app>-<what>.txt`: the plain text copied with it
- `<app>-<what>.json`: the document Molat reads from the HTML

## Captured

| Capture | App | How |
|---|---|---|
| `libreoffice-writer` | LibreOffice Writer 24.2.7 on Linux | `capture-libreoffice.py` |
| `libreoffice-calc` | LibreOffice Calc 24.2.7 on Linux | `capture-libreoffice.py` |

The Calc capture's first column reads as centred, which is wrong: #923.

Still needed, each by a person with that app: Word (desktop and web), Excel, Google Docs, Google
Sheets, Pages, Numbers, Notion and Confluence.

## Add one

1. In the app, make a document with sample text only. The capture is published with this repo, and
   apps add names, file paths and document links of their own to what you copy. Include: two heading levels; bold,
   italic, underline, strikethrough and highlighted text; a link; a line break inside a paragraph;
   a bulleted and a numbered list, each two levels deep; a quotation; code; and a table with a
   header row, merged cells and an empty cell. For a spreadsheet: merged cells, an empty cell, bold
   and italic cells, numbers, and a cell with a line break.
2. Select all of it and copy. Open `capture.html` in Chrome, paste, and save both files here.
3. Read both files. Replace any name, email address, file path or document id with a made-up one of the same shape.
4. Run `npx vitest run packages/format/test/clipboard-captures.test.ts`. It writes the `.json`.
   Compare that with what you copied. If Molat got something wrong, open an issue and name it under the table above.
5. Add a row to the table, with the app's version and system.
