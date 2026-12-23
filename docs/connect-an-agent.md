# Connect an agent over MCP

`molat-server` serves a small [MCP](https://modelcontextprotocol.io) endpoint for each document, so an agent can read it and edit it while people have it open. Edits go through the same room as every editor's changes: connected editors see them as they happen.

## Endpoint

```
POST /mcp/<documentId>
Authorization: Bearer <token>
Content-Type: application/json
```

- Streamable HTTP, JSON responses only (no event stream). `GET` and `DELETE` answer 405.
- `MCP-Protocol-Version` is optional; when sent it must be `2025-06-18`, `2025-03-26` or `2024-11-05`, or the call fails with 400. `initialize` answers with the version it speaks.
- JSON-RPC 2.0, one request per call: a batch (a JSON array) is refused. Methods: `initialize`, `ping`, `tools/list`, `tools/call`. Notifications get `202`.
- The server is stateless: there is no session id, and each call is checked on its own.

Optional headers name the agent in the edits it makes: `Molat-Agent-Model` (for example `claude-sonnet-5-5`) and `Molat-Run-Id`. Each is at most 128 printable ASCII characters.

## Auth

The token goes to the server's `Authorize` hook with the document id, like a WebSocket client's. A missing, invalid, expired or wrong-document token gets HTTP 401 with `WWW-Authenticate: Bearer`. An edit is made by the actor the hook returns, as `{ kind, id, model?, runId? }`. `kind` is the principal's own (a token with none is a `user`): a client cannot make itself an agent, so issue agent tokens with `kind: "agent"`. Issuing them is up to you; with the development authorizer, `signToken(secret, { sub, doc, access, exp, kind: "agent" })` makes one.

Connected editors receive each edit with that actor, and see the agent among the people present for about 30 seconds after it.

| Tool | Needs access |
|---|---|
| `read_document`, `search_document`, `slides_outline`, `slides_read` | `read` (or any higher level) |
| `add_comment` (when the server has a comment store) | `comment`, `suggest` or `edit` |
| `insert_blocks`, `replace_text`, `patch_document` with `suggest: true` | `suggest` or `edit` |
| The same tools without it, `resolve_suggestions`, `slides_update`, `create_chart`, `update_chart`, and each block command | `edit` |

`tools/list` shows only the tools the token may call. Give an agent a `suggest` token when a person should have the last word: everything it writes then waits to be accepted or rejected.

## Tools

Inputs are JSON Schemas in `tools/list`; the rules are those of the engine's agent operations (`readDoc`, `searchDoc`, `runAgentEdit` in `@molat/engine`).

- `read_document`: blocks by id, or a page of blocks in document order. Every block comes with a `hash`; the result's `rootHash` stands for the top level. A block with a pending suggested change to its structure also has a `suggestion`: its `kind` (`insert`: a suggested new block; `split`: split off the block `from`; `join`: to be joined into the text block before; `remove`: to be removed with all it holds; `move`: moved to where it reads now, and put back if rejected, with `previous` when its type changed too; `set`: its type and attrs changed from `previous`), the `suggestion` id and the `author`. Until someone accepts or rejects it, the block reads as it is now, so check it before editing a block that is about to be joined, split or removed. The document keeps an empty block in the former place of a block suggested to move; reads, searches and indexes leave it out.
- `search_document`: finds plain text, with a block id, an offset range and the block's hash for each hit.
- `insert_blocks`: inserts blocks `after` or `before` a block, or at an `index` of a parent.
- `replace_text`: replaces a range of one text block.
- `resolve_suggestions`: accepts (`accept: true`) or rejects the pending `suggestions`, by id, in one step. It needs the hash of every block they change.
- `add_comment`: starts a comment thread on a range of one text block, with `body` as its first comment. See "Suggestions and comments".
- `slides_outline`, `slides_read`: the document as a deck (a heading at `headingLevel` or above, or a horizontal rule, starts a slide; without a `headingLevel` it is the highest level the document has more than once, or 1, and the outline says which): each slide's index, title, block ids and whether it has speaker notes, and one slide's blocks with the `expectedBlocks` an update needs. The deck is the document without its pending suggestions; `hasSuggestions: true` marks each slide that has some on its text or blocks. An outline page lists at most 500 block ids in all; a slide with more has its ids cut, with `idsTruncated: true`.
- `slides_update`: replaces one slide's `title` text, its `body` blocks, or both, in one undoable step. Notes and rules stay; a body block that would start a new slide is refused, and so is clearing the body of a slide without a title (it would join the slide before). A title update works on a slide of any size; a body too large to replace in one update is refused with `too_large` and `field: "body"`, and a title or body with pending suggestions with `suggestions_pending`: they would be lost.
- `patch_document`: applies a list of engine operations in one step.
- `create_chart`: inserts a chart block, placed like `insert_blocks` (`at`). Give the data as `csv` (a header row, then one line per row; at most 262,144 characters) as `tableId`, the id of a table block whose first row names the columns (its data is taken once), or as `source`, `{ "tableId": "...", "columns": ["Region", "Sales"] }` (`columns` is optional: the header names to draw): the chart then follows that table and redraws when it changes, and keeps its last data with a "source missing" note if the table is deleted or no longer fits. An edit that removes the table also stores its last data in the charts that followed it (see below). Pass the table's hash in `expectedBlocks` for `tableId` and `source`. A `source` can also be CSV at an address: see "Charts that follow a URL". `spec` is a chart spec (`{ "version": 1, "type": "column", "x": "Month", "y": ["Revenue"] }`); leave it out to get the best chart for the data.
- `update_chart`: changes the chart `blockId`'s data (`csv`, `tableId` or `source`), its `spec`, or both, in one undoable step. What you leave out stays (a chart that follows a table keeps following it and takes the table's current data; one that follows a URL keeps following it, without a new fetch), and the spec must still fit the data. `csv` or `tableId` makes the chart stop following its source; `source: null` does the same and keeps the data.
- One `block_<command>` tool for each command of each custom block the server was given (`mcp.blocks`). Its `args` go to the command; the edit it returns is applied like a patch. A command must not change `context.doc`, which is frozen because other calls read it too: one that does fails with `command_failed`.

The chart tools read the CSV, check the spec and draw the chart once before they edit. A chart that does not draw fails with the chart error's own `code` and `message`: `input_too_large`, `too_many_rows`, `too_many_columns`, `too_many_cells`, `cell_too_large`, `unclosed_quote`, `empty_table`, `invalid_spec`, `unsupported_version`, `unknown_column`, `wrong_column_type` or `value_out_of_range`. The CSV is stored in a normal form (comma-separated, line feeds with a closing one, quoted where needed), not as sent. A chart whose data is an attached file (a person attaches one in the chart panel when the data is over the 262,144-character inline limit; the chart keeps its address and fetches it, at most 5 MB, 100,000 rows and 200 columns, served as CSV, tab-separated or plain text, as `application/vnd.ms-excel` (how Windows labels `.csv` files), as `application/octet-stream` (the default of object stores) or with no content type) cannot be read by these tools: `update_chart` with only a `spec` is refused, and `csv`, `tableId` or `source` replaces the file. Exporters (HTML, DOCX, PDF) do not fetch it and show the chart as its title. A chart made from `csv` or `tableId` holds a copy of its data and does not follow the table afterwards; a chart made from `source` follows its table or its address.

### Suggestions and comments

With `suggest: true`, `insert_blocks`, `replace_text` and `patch_document` make their edit a suggestion, as an editor in suggestion mode does. People see it as the agent's, and accept or reject it. The result's `suggestions` lists the ids of the suggestions the edit made or added to.

- Text suggested for removal stays in its block until the suggestion is accepted, and new text goes after it. The later operations of a patch count both, and so do the offsets of the next read.
- Removing a block needs the hash of every block inside it too, as a direct removal does.
- What the same agent suggested before and removes again goes for good. What someone else wrote in it does not: it is suggested for removal, and a block with words someone else suggested can't be removed until those are accepted or rejected (`suggestion_unsupported`).
- Formatting, and changes to the rows, columns and cells of a table, can't be suggested: they fail with `suggestion_unsupported`.
- `read_document` shows pending suggestions with their ids: the `suggestion` field of a block, and `insertion` and `deletion` marks (`attrs.suggestion`, `attrs.author`) on text. A `comment` mark (`attrs.thread`) shows where a thread is anchored.

`add_comment` keeps the thread in the comment store you give the server, with the agent as its author, and anchors it in the document. It returns the `thread` id. molat-server keeps no threads of its own, so without a store the tool is not listed. Besides the errors of an edit, it can fail with:

- `empty_range`: the range holds no text.
- `comment_not_stored`: the store refused the comment or did not answer; `details.kind` says why when the store does. Without a `kind` it may have stored the comment all the same, so sending it again can make a second thread. The document did not change.
- `comment_not_anchored`: the thread `details.thread` is stored, but the text changed in the meantime, so it is not attached to it. Do not repeat it: editors list it with the words it was about.

### Charts that follow a URL

`create_chart` and `update_chart` take `source: { "url": "https://data.example.com/sales.csv", "refreshMinutes": 60 }`. The server fetches the address once before the edit, stores the data in the chart, and fetches it again while the document is open.

- **Address:** http or https on port 80 or 443, public, without a user name or password, at most 2,048 characters. Everyone who can read the document can read the address, so don't put a secret in it. Imported Markdown and HTML can bring charts with an address too, and the server fetches those like any other.
- **Answer:** CSV whose first row names the columns, at most 262,144 characters, with the content types listed above for an attached file. It must arrive within 5 seconds.
- **`refreshMinutes`:** a whole number from 5 to 10,080 (a week). 60 when left out.
- **Refresh:** only while someone has the document open, and soon after it is opened if the data is due. The chart changes only when the data does. The change is nobody's edit, so undo has no step for it, but it does change the chart's `hash`. When an undo, or rejecting a suggestion, puts a chart back as it was before a refresh, its older data comes back too, and the server fetches again within about half a minute. It only knows data from since it started: after a restart, such a chart waits for its normal time. If a fetch fails, or the new data no longer fits the chart, the chart keeps the data it has until the next try.
- **Limits:** 20 charts of a document are refreshed. A document's refreshes, and one actor's tool calls, each get 20 fetches at once and then 4 a minute.
- **Errors:** a fetch that fails gives its own `code`: `blocked-address`, `blocked-port`, `blocked-redirect`, `too-many-redirects`, `timeout`, `too-large`, `unsupported-content`, `upstream-status` or `network`. The server adds `rate_limited` and `busy` (retry later), and `chart_urls_off` when it does not fetch charts.

Editors and exports show the stored data and never fetch. New data (`csv`, `tableId`, a table `source`, or data typed in the chart panel) replaces the address, and `source: null` drops it and keeps the data. `MOLAT_CHART_URLS=off` stops the server from fetching charts; when you embed the server yourself, it fetches none until you pass `chartUrls: {}` to `createCollabServer`.

Every edit tool takes `expectedBlocks`, the hashes from `read_document` or `search_document` of each block the edit addresses (and `$root`'s `rootHash` when it gives a top-level index), and an optional `dryRun`. A dry run checks the edit and returns the operations it would make, and changes nothing.

An applied edit returns `blocks` (as they are now), `rootHash` and `saved`. `saved` is always `true`: the edit is stored. Otherwise the call fails:

- `not_saved`: the edit was applied and sent to connected editors, but writing it to storage failed. The server keeps it and retries, so do not repeat the edit. `details` has what an applied edit returns.
- `document_unavailable`: the document could not take the edit. Read the document again before you retry, since part of the edit may be in it.

An edit that removes a table gives its last data to the charts that followed it, up to the first 1,000 charts in the document and 2,000,000 characters of CSV. `blocks` lists each of them with its new `hash` and without its `attrs`; `read_document` has those. Their updates are not in `opCount`, nor in the `ops` of a dry run. `chartsNotRefreshed`, when present, is the number of charts that keep the data they already stored, because they are past those limits or the table could not be drawn. If the document has no room for the data, the edit fails with `document_too_large`: unlink the charts first (`update_chart` with `source: null`), then remove the table.

Offsets (`from`, `to`, `offset`, `length`) count UTF-16 units, as string indexes do in JavaScript and Java, and each atom (a mention, a line break) counts as 1. In Python, `len(text.encode("utf-16-le")) // 2` is the length of `text` in these units. An emoji takes 2 units or more; an offset between the two units of one character is refused with `offset_inside_character`, whose `details` give the wrong `offset`, the `field` it came from, and the nearest right offsets, `before` and `after`. Flags, families, skin tones and accents are made of several characters, and an offset between those is allowed.

Text may not hold half of such a pair (a lone surrogate): each half is stored as U+FFFD. A new block id that holds one is refused.

If a block changed since it was read, the call fails with `version_conflict`; read again and retry. `expected_blocks_missing` lists the hashes the edit still needs.

## Errors

A bad call is a tool result with `isError: true`. Its `structuredContent.error` is the engine's error as it is: `{ code, message, fix?, details? }`. Codes include `invalid_request`, `too_large`, `too_deep`, `block_not_found`, `offset_out_of_range`, `offset_inside_character`, `version_conflict`, `expected_blocks_missing` and `forbidden` (the token's access is too low). The server adds `document_unavailable` (the document could not be loaded), `document_unreadable` (it holds content the server cannot edit), `document_too_large` (no room left under the size limit), `command_failed` (a custom block command threw or returned no operations) and `internal_error`; `internal_error` is worth a retry or a report to the operator. A patch that removes more blocks than `expectedBlocks` can hold fails with `too_large` and `details.field: "ops"`, `details.limit: "removed blocks"`.

Protocol problems are JSON-RPC errors: `-32700` (not JSON), `-32600` (not a request, a batch, too large or too deeply nested), `-32601` (unknown method), `-32602` (unknown tool, bad parameters), `-32000` (unauthorized, rate limited or shutting down).

## Limits

- Request bodies: 1 MiB by default (`mcp.maxBodyBytes`), answered with HTTP 413. JSON nested deeper than the engine allows is refused before it is parsed.
- Calls per actor: 20 a second sustained, 100 at once (`mcp.rate`); past it, HTTP 429 with `Retry-After`.
- Documents kept between calls: 16 MiB of encoded size across documents by default (`mcp.maxKeptDocumentBytes`), up to about 110 MiB of memory. Past it, the one read longest ago is read again when needed. The last document read is always kept, so 0 does not turn this off.
- An edit that would take the document past `maxDocumentBytes` fails with `document_too_large`.

## Turning it on or off

The shipped `molat-server` serves the endpoint unless it is started with `MOLAT_MCP=off`. When you embed the server yourself, it is off until you pass `mcp`:

```ts
createCollabServer({ ...options, mcp: { blocks: [pollBlock] } }); // `mcp: {}` for the built-in tools only
```

`mcp.comments` turns on `add_comment`: a function that gives your `CommentStore` (`@molat/backend`) as one actor sees it, `(actor) => store`. The store sets that actor as the author.
