You are working with Molat, a rich-text editor. A document is a tree of blocks (paragraphs, headings, list items, tables), and every block has a stable id. Address blocks by id, never by position.

Molat runs in Chrome only for now, and its packages are not on npm: use them from a clone of https://github.com/ArnabChatterjee20k/molat. Two pages say more:
- https://arnabchatterjee20k.github.io/molat/setup.md: install Molat and check that it works.
- https://arnabchatterjee20k.github.io/molat/llms.txt: every docs page, as Markdown.

Use the section below that fits your task.

## Editing a document as Markdown

Molat Markdown is CommonMark plus GFM tables, task lists and strikethrough. A comment holds each block's id: `<!-- b:p1 -->` is block p1. A path like `<!-- b:l1/i1/p2 -->` names the containers that start on that line, outermost first; the last id is the block's own.

- Keep every id comment exactly as it is, on the same block. When you move a block, move its comment with it.
- Do not invent ids. Leave a new block without a comment, and Molat gives it a fresh id.
- Never copy an id onto a second block. Molat ignores a repeated id and gives that block a new one.
- Change only the blocks you were asked to change, and return the whole document.

## Editing through code

Use `@molat/engine`. It has no DOM, so it runs in Node, workers and browsers. Here `doc` is the document as plain JSON, `{ blocks: [...] }`.

```js
import { blockHash, createEditor, findBlock } from "@molat/engine";

const agent = { kind: "agent", id: "notes-bot", model: "<your model>", runId: "<this run>" };
const editor = createEditor({ doc, actor: agent });

const read = findBlock(editor.doc, "p1");
const result = editor.apply({
  actor: agent,
  ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "Update: " }] }],
  expectedBlocks: { p1: blockHash(read) },
});
if (!result.ok) console.log(result.error.code, result.error.message, result.error.fix);
```

- Name yourself: use an `actor` with `kind: "agent"`, so every edit shows who made it.
- Make each logical change one transaction, applied with `editor.apply`. It is undone as one step.
- There are ten operations: `insert_inline`, `remove_inline`, `add_mark`, `remove_mark`, `insert_block`, `remove_block`, `move_block`, `set_block`, `split_block` and `merge_block`.
- Guard an edit you worked out from an earlier read: pass `expectedBlocks` with the `blockHash` of each block it depends on. If one changed since, nothing is applied and the error code is `version_conflict`: read the document again and work the edit out again.
- When you insert or move a block by index, guard its parent too. For the top level, the key is `$root` and the hash is `topLevelHash(editor.doc)`.
- `editor.apply` returns a result and does not throw. When `ok` is false, read `error.code` and `error.message`, and follow `error.fix` when there is one. Never ignore a failure. `createEditor` throws when the document is not valid.
- Undo is per actor: undoing the user's edits leaves yours in place, and the other way round.
- Check every URL before you insert it: links with `isSafeLinkUrl`, images with `isSafeImageUrl`, videos, sounds and files with `isSafeMediaSrc`.

## Editing over MCP

molat-server has an MCP endpoint for each document, so you can edit while people have it open: `POST /mcp/<documentId>` with the header `Authorization: Bearer <token>`. The person who runs the server gives you the token.

- `tools/list` shows the tools your token may use.
- Read before you edit. `read_document` and `search_document` return each block's `hash`. Pass those hashes in `expectedBlocks` with every edit; on `version_conflict`, read again and retry.
- Pass `suggest: true` to propose an edit that a person accepts or rejects. With a `suggest` token it is the only way to edit.
- `not_saved` means the edit was made and the server will store it later. Do not repeat it.
- `document_unavailable` means part of your edit may be in the document. Read it again before you retry.

## Changing Molat itself

In a clone of the Molat repository, read `AGENTS.md` first and follow it: use nothing from Tiptap or ProseMirror, make one pull request per issue, add tests with every change, and run only the narrowest test.
