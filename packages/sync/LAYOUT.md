# How a Molat document is stored in a Y.Doc

`@molat/sync` keeps an editor's Molat `Doc` and a Yjs `Y.Doc` in step. This file is the storage
format: anything that reads or writes the Y.Doc directly (the server, importers, tests) must follow it.

## Shape

```
Y.Doc
├── getMap("blocks"): Y.Map<BlockId, Y.Map>     every block, flat, keyed by its id
│   └── <block id>: Y.Map
│       ├── type:     string                    block type, e.g. "paragraph"
│       ├── attrs:    JSON object               all attrs ({} when none)
│       ├── extra:    JSON object               `Block.extra`, only when the block has any (see "Extra fields")
│       ├── suggestion: JSON object | null      `Block.suggestion`; null once cleared, absent on a new block without one (see "Block suggestions")
│       ├── kind:     "text" | "container" | "atom"   written once, never changes
│       ├── parent:   BlockId | null            null = top level
│       ├── order:    string                    fractional order key among siblings
│       ├── text:     string                    text blocks only: key of the shared text holding its content
│       ├── boundary: string                    text blocks only: token of its boundary in that text
│       ├── sortsByText: true                   only on a block split off another (absent otherwise): it sorts by its text
│       ├── joined: true                        only on a text block joined into another, or whose removal keeps what others are typing in it (see "Joined blocks")
│       └── removed: true                       only on a container that was removed (see "Removed containers")
├── getMap("texts"): Y.Map<string, Y.Text>      shared texts, each holding several text blocks' content
└── getArray("reviewMarks"): Array<record>      comment and suggestion marks by character id (see "Review marks")
```

- **Flat map, not nested types.** A move rewrites two keys of one block (`parent`, `order`), not
  a delete and re-insert, so a move never loses concurrent edits to the moved block's text.
- **`type` + `attrs` are always written together**, and so are **`parent` + `order` for a move**
  (re-keying a block in place writes only `order`, so it never cancels a concurrent move). Yjs settles
  concurrent writes to a map key the same way for every key written by the same transactions, so
  the pair a replica sees always came from one operation. Concurrent `set_block`s therefore never
  mix one side's type with the other side's attrs (e.g. a paragraph with a heading level). The
  cost: concurrent changes to two different attrs of one block keep one side's attrs, not both.
- **`kind`** says whether the block has `content` (text), `children` (container) or neither (atom).
  The schema decides kind per type; storing it means the Y.Doc can be read without the schema. One that is
  missing or not its type's is not taken as it is: see "Blocks the schema doesn't allow".

## Text: shared texts and segments

Text blocks do not each have a Y.Text. Their content sits in shared Y.Texts (`texts`), several
blocks per text, one **segment** per block:

```
{ block: "p1", boundary: "1.4" }  Hello   { end: true }  { block: "p2", boundary: "2.9" }  world  { end: true }
└──────── boundary embed ───────┘ content └─ end marker ┘
```

- A **boundary embed** `{ block, boundary }` starts a block's segment. Everything after it up to
  the next boundary belongs to that block; end markers inside do not count. The entry's `text`
  and `boundary` say which boundary is the block's: a boundary whose token is not the one its
  block's entry names (the block was removed, or removed and re-inserted) shows nowhere.
  Tokens are `clientID.clock` in base 36, unique per boundary.
- An **end marker** `{ end: true }` closes a block's content. Typing at the end of a block goes
  before it; a block inserted after it goes after it. The two never compete for the same spot in
  Yjs, so concurrent typing at the end of a block never jumps into a block inserted after it.
  One that starts the text of a joined block also names it, `{ end: true, block: "p2" }` (see "Joined blocks").
- Text before the first boundary of a shared text shows nowhere.
- If a token appears on two boundaries (only a broken or hostile peer writes that), the first in
  text order counts. A value in `texts` that is not a Y.Text is ignored; a shared text replaced or
  deleted under its key takes its blocks' content with it (they show the new text's, or none).
- Offsets match Molat offsets exactly: text counts UTF-16 code units and each inline atom is one
  embed, length 1. Boundaries and end markers are not counted.

**Why.** Yjs cannot move text from one Y.Text to another, so with one Y.Text per block a split
had to copy the tail into the new block and a merge had to copy the merged text. Text typed into
the tail or the merged block at the same time stayed behind or was lost, and two concurrent
splits of one block duplicated text. Here a split inserts a boundary and a merge deletes one;
no text moves, so concurrent typing ends up where its author put it.

| Operation | What it writes in the shared text |
|---|---|
| `split_block` in the middle | `{end}` and the new block's boundary at the split offset, after the end markers there but before those that name the blocks whose text it takes (in an undone join: before the new block's own name). When it undoes a join that copied text, the text goes back to the block's former segment instead, under a new boundary |
| `split_block` at the end | the new boundary and `{end}` right after the original's end marker |
| `merge_block` of the next block | deletes hidden leftovers between the two segments and the merged block's boundary, and puts `{end, block}` on both sides of where that was; the original's end marker stays (inside the result), so a concurrent split at its end still leaves it one |
| `merge_block` of blocks in different texts, or with a shown block between their segments | copies `{end, block}` and the text (as before) and clears the merged block's content |
| `remove_block` | deletes the content and the markers that name joined blocks, **keeps the boundary and the other end markers**: text a peer types into the removed block at the same time stays hidden instead of joining the block before it, and a concurrent merge of it still leaves the result an end marker. The empty line of a moved block's former place also keeps its entry, and with `keepsLateText` every text block does (see "Joined blocks") |
| `insert_block` | a new segment right after the nearest text block before it in reading order (across containers), or before the nearest one after it, so merging them later is a boundary deletion. The empty block that keeps a moved block's former place (`moved`) goes in a shared text of its own kind instead, and nothing is placed next to it: between its neighbours it would take in the text of the block after it when a peer who hasn't heard of the move joins that block to the one before |

### Joined blocks

A join leaves the joined block's text to whatever boundary comes before it. If someone else removed
that block at the same time, or joined it elsewhere, or undid adding it, no entry names that boundary and
the text would show nowhere (#848). So a join keeps the joined block's entry, marked `joined: true`, and
the end marker where its text starts names it (`joined-text.ts`):

- **The name is on both sides of the deleted boundary.** Someone can type at the start of the block, or add a block
  before it, at the same time as the join. Yjs puts the typed text after the old boundary and the added block before it.
  The first name is where an undo, or Enter at the same spot, puts its new boundary: before the old one, so before
  the typed text, whoever's client id is lower. The second is where the text still starts when a block was added in between.
- A joined block shows nowhere while an entry names the boundary its text is under. That block shows the text.
- **Loose text** is a segment with text that no entry names. It goes whole to one block: the first one
  named in it, with text after the name, that is joined and shows no other text. One with text between its name and
  the next name comes before one with only its name there, whose own text can be elsewhere. Shared texts are gone
  through by key, segments in text order, so every replica and every fresh load picks the same block.
  Showing it writes nothing.
  - A segment whose own block was joined, and that holds text before any name (typed there while a join
    copied the rest), goes to that block first. Without such text it goes to that block last, when no named
    one takes it.
  - A named block that isn't joined takes it too while it has no text of its own: its join was undone, but
    its text had gone to a block someone added in between, or two people undid the join at once. So does one whose
    text was under another block's boundary, when someone joins that block at the same time and so deletes the boundary (#1223). If its
    segment holds another joined block's text by then, that block shows it.
- The block shows where its entry's `parent` and `order` say, with its own type and attrs.
- The first local operation that names it makes it an ordinary block: its entry takes the `text` and
  `boundary` of the segment it shows, and `joined` goes. That boundary embed keeps the other block's id.
  So an entry's boundary is valid when the embed names the block **or an end marker in the segment does**.
  If several entries name one segment that way, the first of them in the segment has it. When a split takes the
  text such a name comes after, the original's part gets another name for it instead of a plain end marker,
  also when the split undoes a join and the text goes back to its former segment.
- Removing the block that shows a joined block's text also deletes the end marker that names it and its
  entry, unless there is a single name with no text after it: a block added in between has the text. A join that copies
  the text copies the names with it. Until then a join keeps about 260 bytes,
  also when the joined block has no text or its text is deleted: someone can be typing in it at the same
  time and remove the block it is joined into.
- Known gaps when a join copies the text (#1067). A block shows one segment, so text typed in the joined block at the
  same time hides the copy once the block it went into is removed. And when someone else splits the joined block and
  removes its first part, the copy names a block that is gone, and the split-off part is left empty.
- **The empty line of a former place is kept the same way (#1122).** It goes when the move is accepted, rejected or undone, which
  is nobody's choice to remove what someone else is typing there. So `remove_block` leaves its entry with `joined: true`, without its
  suggestion, and its boundary. Text that arrives under that boundary is loose text, and shows as a line of its own where the
  former place was. A list item (or other container) that kept a former place and holds only such lines also keeps its entry, without its
  suggestion and not marked `removed`: like any container left empty, it shows again only once a line in it does. So the words
  stay an item of the list, as when they had arrived first. If someone removes the list, or another block around it, on
  purpose while the move is still suggested, the words stay as a line where that block was. If the move was accepted or rejected before
  that, they stay in their item, which shows as any item without its list does. Within the change that resolves the move, blocks that
  go back after such an item get an order key after its key, as with equal keys the ids would decide. If the line is put back while it
  is still empty (undo), its new entry has the same `text` and `boundary`, so the text shows there. Each resolved move leaves one such entry per empty line, with its boundary and end marker.
- **A cancelled answer's paragraphs are kept the same way (#1270).** Cancel removes only what nobody has changed, as far as this
  copy knows. Someone who is offline can have typed there. So its transaction has `keepsLateText`, as every undo has (#1330), and `remove_block` then
  leaves the entry of each text block with `joined: true`, without its suggestion, and its boundary. Text that arrives under that
  boundary is loose text, and shows as a line of its own where the paragraph was. One from a list, quote or table shows in the
  place of that (see "Removed containers"). If the block is put back (undo, redo) before any text arrived, its new
  entry has the same `text` and `boundary`, so the text shows in it. Each such paragraph leaves about 170 bytes. A removal
  without `keepsLateText`, as when someone deletes a block, deletes the entry, and text typed there meanwhile stays hidden.
  Table repair sets it too (#708): nobody chose to remove the empty hidden cells it takes out.
- A `joined` that isn't `true`, or on a block that isn't text, counts as absent. A `block` in an end marker
  that isn't a string, or names no such block, is ignored.
- Documents from before this have neither, and read as they did. A version from before this ignores both, so
  it shows an empty block for each joined one: deploy server and clients together.

### Text held by another line

**Not in use yet (#1067):** nothing writes this, and `readDoc` and the binding follow it only with an internal option
(`showsHeldText`), which everyone in a document has to have the same. It is for joins of blocks whose texts aren't next to each other, which copy the text for now.

Both texts stay where they are (`line-places.ts`). An end marker in the first one's text holds the second,
`{ end: true, holds: "p2", at: <token>, text: <key>, start: <token> }`, and the entry of `p2` has the same token as `joinedAt`.
`text` and `start` say where the text of `p2` is, as its entry does (`text`, `boundary`).

- The text of `p2` is shown at that marker, and `p2` has no line of its own. It can hold others in turn.
- The entry decides which marker counts, so after two joins at the same time one of them does, the same for
  everyone. If two markers have its token, the first counts (shared texts by key, then in text order).
- `p2` shows itself when no shown text has its marker: the other line was removed, the join was undone, or the other
  line isn't shown because it is stored under a missing block. Of blocks that hold each other in a ring, the one with
  the smallest id shows itself (of those not stored under a missing block, if there are any).
- If someone removes `p2` at the same time as the join, its entry is gone. What was typed in it meanwhile is still under its
  boundary, and shows at the marker whose `text` and `start` name that: a remnant. What the other person removed stays removed.
  This is only for text that no block shows, by its entry or as loose text (see "Joined blocks"), and of markers with one place
  the first counts, so it shows once at most. If the removal is undone, `p2` is back as it was removed, and the remnant stays where it is.
- A block stored under a held one goes where that one was, like one stored under a removed container.
- A `joinedAt` on a block that isn't text, or that also has `joined`, counts as absent. So does a marker with values
  that aren't strings.
- A version from before this takes the marker for a plain end marker and shows both lines.
- Known limit: a paragraph that holds a line, and is stored in a loop of blocks with a removed one in it, can be shown
  nowhere, and the held line with it. Editors don't write such a loop.

How a line that holds another is edited:

| Edit | What is written |
|---|---|
| Typing where the two texts meet | at the end of the first one |
| Deleting or formatting across them | one edit in each text, in one transaction |
| `split_block` where the held text starts, giving it back its own id (an undone join) | the marker goes, and the held block has its line again; what the line had after the held text goes to its end |
| `split_block` elsewhere | as in any text. A marker after the split goes along. In a held text, what the line has after it is copied to the new block's end |
| `merge_block` of another block | as for any block, at the end of the last text in the line, or after the last marker in the line's own text when that is a remnant: with a name in it, it would be loose text of the block named. It writes no marker yet |
| `remove_block` | also removes the text and the entry of what the line holds |
| `insert_block` or `split_block` with the id of a held block | first turns that join into one that copied the text (`joined`) |

A change by someone else that makes a line held reaches the editor as a join, and one that lets it show itself again as a
split. Which lines are held is worked out again only when a change touches a marker, a block with one or named by one,
or what such a block is stored under. That takes time in proportion to the number of markers. If a block has two markers with
its token, or is in a ring, an edit can change which one counts. The editor then gets the lines it is about again.

**A split in a removed block, at the same moment as a join across it.** The join deletes what it sees
between the two texts. The other person's new boundary isn't in that, so the joined text ends up behind
the boundary of a block that was removed with the rest, where nothing shows it (#787). A binding that
hears of such a change notes it, and `returnStrayText` deletes that boundary and what else lies between, as
the join would have. The text is then where the join put it, and nothing is copied. `bindEditor`
calls it when `canWrite` is set; replicas that do so at once delete the same items, and agree. A block split off in a
removed container shows in that one's place (see "Removed containers"). Its text goes back in the same way when a join put it in the
block before. It has a joined block's name then, and only blocks split off like it lie between: a join deletes the
boundaries it sees there, and removing a block keeps them.

**Several shared texts.** A remote change makes Yjs walk the whole Y.Text it touched, so one
Y.Text for the whole document would cost every keystroke a pass over the document. A new text
block goes into its neighbour's shared text while that has fewer than `textCapacity` segments
(default 128, a `bindYDoc` option); otherwise into a new one, created under a fresh key in
`texts` (keys are tokens too, so replicas never create the same key). A split in the middle of a
block always stays in its text. Moving a block never touches its text.

- **Marks are formatting attributes** (review marks excepted: see "Review marks"). Key = mark type, value = the mark's attrs, or `true` when it
  has none. So a second mark of the same type replaces the first (links, bold). A mark with `extra`
  stores `{ ...attrs, "\u001eextra": extra }` as its value (see "Extra fields").
- **Marks whose spec has `allowsOverlap`** (e.g. comments) use one key per attrs value:
  `type + "\u001f" + canonical JSON of attrs`. Two comments on the same text are two keys, so both
  survive concurrent adds, and `remove_mark` with `attrs` clears only the matching key.
- **Inline atoms are embeds**: `{ type, attrs?, extra? }`, with their marks as formatting attributes.
- Inserted text always carries an explicit attribute set, so it never picks up marks from its
  neighbours; marks are exactly what the operation said.
- **Every edit ends formatting with its own markers** (`src/format-ends.ts`, #788). Yjs stores
  formatting as markers between characters: a value holds until the next marker for its key. On its
  own it leaves the end of a range to a marker that is already there, or restores the old value just before
  one. A concurrent edit that deletes that marker then lets the value run on over text nobody
  formatted, into the next block. So after an edit, for each key it formatted, and each key with a marker where
  it deleted text:
  - where its range ends, there is a marker the edit wrote itself;
  - a value it writes that goes on after that has such an end too, where that value stopped before.
  - where it deleted a marker and the value goes on, its own marker stands behind the deleted one. Someone else can
    have ended an earlier value just before that marker, counting on it to start the next (#931).

  The text reads the same, and clients from before #788 read it the same way. They still write the old way, so
  formatting can spread when one of them takes part. Text it has spread to in a stored document can't be
  told from text someone formatted, so nothing repairs it.
- **Our reading of a change writes nothing** (`src/text-delta.ts`). Yjs's `event.delta` deletes markers
  that look redundant. While an update waits for one it builds on, Yjs has applied only its deletions,
  so a marker that is needed can look so. Someone who edits in that state still stores the formatting
  they see at that moment. That takes updates that arrive out of order, which Molat's server doesn't send.
  A client that only watches can still write, rarely: after a remote change, Yjs's own cleanup deletes
  markers it finds redundant, and that deletion is sent to everyone.
- **Only strings, embedded objects and shared types are content.** A peer can store other kinds of item in
  a shared text, or an embed that holds a string or number. Nothing shows them, and edits leave them where
  they are. Yjs counts them in its indexes, so the binding counts them in when it writes to such a text.
- **Marks that exclude each other.** `add_mark` removes conflicting marks (its `excludes`, and
  types that exclude it) on its range. Two replicas can still add `bold` and `code` to the same
  text at once, and both are stored. The text then shows only one, the same on every replica: the
  mark whose spec excludes the other, or on a tie the smaller type name. Remote changes that
  touch such marks are sent as `remove_mark` + `add_mark` for the range, from what the text shows,
  and a local `remove_mark`, or an `add_mark` that clears a conflicting mark, also clears hidden
  marks on its range so they never reappear.
  Because of this, `readDoc` and `bindYDoc` take the schema; pass the same one to both. With none,
  the engine's default schema gives the mark rules, as it does for an editor created without one
  (#729). Before that, clients with no schema stored `comment`, `insertion` and `deletion` by type
  alone, so a second one replaced the first. Such keys are still read, and removing the mark clears
  them; a mark stored under both keys shows once. A tab still running that older code with no schema
  deletes comments and suggestions stored the new way when it removes formatting from the same text.

## Review marks

`comment`, `insertion` and `deletion` (the engine's review marks) are not Y.Text formatting.
Formatting is a pair of boundary markers, so under concurrent edits it spreads to a peer's typing
between them, is lost when the text around it is deleted, and comes back on the text after a
peer's insert (Yjs closes inserted text with a marker that restores the old value). Accept and
reject delete text based on these marks, so they are stored by character instead (#527):

```
getArray("reviewMarks"): one record per element
{ key: "comment\u001f{\"thread\":\"t0\"}", value: { thread: "t0" } | null, runs: [client, clock, length, ...] }
```

- `key` and `value` are the mark's formatting key and value as for any other mark (above);
  `value: null` removes the mark.
- `runs` are the Yjs item ids (`client`, first `clock`, count) of the characters and inline atoms
  the operation applied to: those the writer had. Item ids never change.
- **A character has a review mark** with the value of the last record, in array order, that names
  the mark's key and the character's id. Yjs places an element after the last element its writer
  had, so a record written after seeing another comes after it: removing a mark beats adding it
  earlier, and concurrent records have one order on every replica.
- If no record names the key for a character, its Y.Text formatting decides: documents written
  before records existed keep their review marks, with no migration. The binding never writes
  review mark formatting; text it inserts carries an explicit attribute set without them, so old
  formatting never reaches new text.
- Writes: inserted text or atoms with review marks get a record per mark over their new ids;
  `add_mark` / `remove_mark` (and the clearing done for a conflicting mark) get one over the ids in
  range. A writer splits a record past 1,000 runs. Where a range starts or ends between the halves
  of a surrogate pair, the writer first replaces the pair in the Y.Text with two U+FFFD, as Yjs does
  where formatting cuts one, so the text reads the same whatever later records cover (#227).
- Text a peer types concurrently has ids no record names, so it gets no review mark it wasn't
  typed with. Text typed inside commented text keeps its comment when the text around it is
  deleted. An accepted or rejected suggestion stays resolved.
- Reading: one walk of a shared text, then per client one sweep over its items and its record
  runs in clock order (each run enters and leaves a heap once), building a piece's attributes only
  where a mark's value changes. Records come from peers: malformed ones are skipped, reading stops
  after 200,000 records or 500,000 runs, and at most 20,000 mark values are put on one shared
  text's pieces; past that the rest show their formatting only, the same on every replica.
- Records of deleted text stay in the array (deleted characters never come back: undo inserts
  new ones).

## Block suggestions

`Block.suggestion` (a pending suggested split, join, type change, move, inserted or removed block, #352) is stored
as its JSON under the entry's `suggestion` key, so peers and a reload see it as pending, not as
accepted (#540). `null` means none; so does no key on a block that never had one.

- **Its own key.** `set_block` with `suggestion` writes it, and with `null` writes `null` (the key
  is never deleted, see "Out-of-order updates" below). A new entry (`insert_block`) gets the key
  only when its block has a suggestion; the key is set, never read, before the entry is in the
  document (Yjs warns on every read of a type outside a document);
  `set_block` without it leaves it alone, also when it changes the type. It is never written with
  `type` and `attrs`, so setting or clearing a suggestion never undoes a peer's concurrent type
  change, and a type change never brings back a suggestion a peer cleared at the same time.
  Concurrent writes to the key keep one whole suggestion (Yjs settles the key), never a mix of two.
- **Through the other operations.** `insert_block` writes it with the entry, for the blocks inside
  too, so an undo that re-inserts a block brings its suggestion back. `split_block` never gives the
  new block one. `merge_block` leaves the suggestion of the block merged into; the merged block's
  goes with its entry, as with `remove_block`.
- **Accept and reject are ordinary operations**, so concurrent ones converge like any others:
  accepting a type change clears the key while rejecting it also writes the previous type and
  attrs (the result: the previous type, no suggestion); accepting a join merges while rejecting it
  clears the key (the result: merged); accepting an inserted block clears the key while rejecting
  it removes the block (the result: removed).
- **Read as peers' attrs are.** `readPeerSuggestion` (`peer-json.ts`) gives the whole value one
  attr value's budget (depth at most 64 counting its own levels, 10,000 values), normalizes it as
  attrs are, and keeps it only if it then passes the engine's `isBlockSuggestion`; anything else
  reads as none, in the binding and in `readDoc`. Keys whose value is `undefined` count as absent
  (in the suggestion, its author, its `previous` and the attrs there), as they do in attrs.
  `isSafePeerUpdate` lets every value this budget accepts through (block entry values: one budget).
- **Fields it doesn't check are kept.** A field from a newer client on a known kind is stored and passed on as it
  is. So is a `contentHash` (a removal's hash of what the block held when it was marked, #722) that is no hash: it
  reads as "not known", and the removal can still be accepted or rejected.
- **Local values are stored the same way.** One that is not valid is stored as none (`null`,
  or no key on a new entry); one that normalizes differently is stored normalized. Either way, after the batch the
  writer's editor gets a `set_block` with the stored suggestion (or `null`), as it gets the stored
  attrs (#184). The attrs correction carries no `suggestion` field, so it never touches the
  suggestion; the suggestion's correction comes after it.
- **Remote changes** come out as a `set_block` with only `suggestion` (and `previous`), after any
  type change of the same block; a block that appears carries its suggestion in its `insert_block`.
- **Out-of-order updates:** as for `type` and `attrs` (see "Operations in, operations out"), the
  binding keeps the last value it saw while the key is missing on an entry it has already read and
  Yjs holds updates back: a peer's update that replaces or clears a suggestion can delete the old
  value at once while its new one waits for an earlier update. Shown as none in that gap, the
  block would read as accepted, and a suggestion-mode type change made then would record the
  suggested type as `previous`, so rejecting it could no longer bring back the original (#614).
  Clearing writes `null`, so an edit never deletes the key; a server restore can, and then nothing
  is held back (see below). A new entry (a re-inserted id) is always read as it is. `readDoc`
  reads the key as it is.
- **Text that two changes at once leave in a suggested new block** (#786). A join, and an Enter or a paste that is
  suggested at the same moment, can put text that was there before into a block suggested as new. Nothing stored says so,
  and rejecting would remove the text with the block. Whoever hears of the other's change sees the text move. With
  `canWrite`, `bindEditor` then has the editor keep it (`keepMovedText`), as a direct join does: the block's `insert`
  suggestion is cleared, and the rest of its text gets insertion marks. Replicas that do so at once write the same. The
  format doesn't change, so a document in which this happened before stays as it is.

## Extra fields and content the schema does not know

The binding never looks at what a name means, so a block type, mark type, atom type or attr name the
local schema lacks is stored like any other, and `extra` (fields from a newer client or a plugin; see
`Block.extra`) is stored as it came:

| What | Where it is stored |
|---|---|
| `Block.extra` | the block entry's `extra` key, one JSON object, written together with the entry (`insert_block`, and `split_block` with `newBlockExtra`). `set_block` changes type, attrs and the block suggestion only, so extra never changes after that; a peer rewriting the key of an existing entry changes nothing the editor shows |
| `TextRun.extra` | a formatting attribute named `"\u001eextra"` on that run's text (value: the JSON object). Runs with different extra are different runs; text inserted without extra carries no such attribute, so it never picks it up from a neighbour |
| `InlineAtom.extra` | the embed's `extra` key |
| `Mark.extra` | inside the mark's value, under the key `"\u001eextra"`. A mark's own attrs never use that key (it is left out of them) |

**Names that come from input cannot collide with the binding's own.** Extra and attrs are always
stored as one JSON object under a fixed key, so their field names (`type`, `parent`, `constructor`,
...) are never entry keys; readers copy them into objects with own properties, so `constructor`,
`toString` and the like stay plain data. Yjs reads `value.constructor` of an object it stores in a Y.Map, so
in the entry's `attrs` and `extra` objects (top-level keys only) a key named `constructor`, or one that
starts with `U+001E`, is stored with one more `U+001E` in front; readers take it off. A `__proto__` key is dropped everywhere (Yjs decodes it as
a prototype). Formatting keys that start with a single `U+001E` belong to the binding (`"\u001eextra"`
today) and are never read as marks. A mark type that starts with, or contains, `U+001D`..`U+001F`, or is a name
every object inherits (`__proto__`, `constructor`, `toString`, ...: Yjs would see it as already set), is stored as `"\u001e\u001e"` + the type with each of those characters written as
`U+001D` and a digit; `markTypeOfKey` reverses it.

**Peers are untrusted.** Extra is read with the attrs reader (`readPeerAttrs`, `peer-json.ts`): depth at
most 64, 10 000 values, plain JSON only. Attrs and extra each have their own budget, as in the engine
(`attrLimits`, `validate.ts`), so a mark or atom with both at the engine's cap is stored in full. A
field that breaks a limit is dropped and the block, run, atom or mark stays. `isSafePeerUpdate` checks
extra with the same caps: a mark's value and an atom's embed may hold two budgets of values (plus their
own wrapper values), block attrs and extra one each. The update size cap applies as before. Remote
changes carrying extra
come out as ordinary operations (`insert_block`, `insert_inline`, `add_mark`) with
`addToHistory: false`.

## Order keys

Siblings sort by `order` (plain string comparison). Equal keys are ordered by where the blocks'
segments are (shared text key, then position in it); blocks without a segment come after, by id.
A block split off another is stored with the original's key and **`sortsByText: true`**. Such a
block sorts by the key of the nearest block before it in the same shared text, under the same
parent, that has no `sortsByText` (its own key when there is none), so blocks split from one block
sort by their text and stay in reading order however their splits interleave (two people pressing
Enter in one paragraph at once). Deriving the key from the text, not copying it once, keeps that
true when a concurrent merge joins two blocks' texts: one replica merges B into A and splits
after the join, another splits B at its start; both new blocks now sort by A's key, in text order
(#145). A split at the end of a block whose shared text is full puts the new, empty block in a
new text with a key of its own instead, without `sortsByText`.
Only a boolean `true` counts; any other value a peer writes there reads as absent. It is a plain
JSON value, so `isSafePeerUpdate` needs no rule of its own for it.

A local edit never reorders blocks it did not touch. When a local move, merge or removal would
change the key a `sortsByText` block derives (it moved, merged or removed the block the key came
from), the binding writes the block's current key as its `order` and deletes `sortsByText` in the
same transaction. A local `move_block` of a `sortsByText` block deletes the flag too. A remote
change that changes a derived key comes out as a `move_block`.
Keys are base-62 strings with a length-prefixed integer part and an optional fraction
(`src/order-key.ts`, our own, ~100 lines): appending or prepending only bumps the integer (4
characters cover millions of appends), and there is always a key between two different keys.
Inserts one after another before the same block (typed lines, a paste) count up in the fraction, so
their keys stay short too. Inserts that keep landing inside the last gap grow the key, the known
worst case of fractional keys: about one character per five or six inserts when each goes before the
last one, and up to about one per two when they alternate between going forward and back.

**Lines split off a list item.** Enter in a list item puts an empty item after it and moves the split-off line in
there. That item has no text of its own to sort by, so its key says where the split was: a key right below the one
that any new item would get there, then the place of the line in its item and of the split in the line, as digits that
sort as numbers (`keyForPlace`). Two people who press Enter in one item at the same moment get the same key up to
there, so the items stay in reading order. More lines put in at that place in the same change get keys right before
the last one, so theirs stay together. Readers only compare keys, so older ones show the same order. Such keys are
about five characters longer, and none is made past 40.

To get the same key as another client, a new item's key is written like this: the key between the item that was split
and the key any new item would get there, the number of the line, the offset of the split, and a closing `V`. A number
is base 62 after a letter for how many digits it has (`a` for one, `b` for two). The offset is counted before any text
put in with the same change. If the key any new item would get begins with the first part, that part goes on as a key
between the two until it no longer does. Example: the item `a0` has nothing after it, so any new item would get `a1`.
Its first line is split at 8: `a0V`, `a0`, `a8` and `V` make `a0Va0a8V`. An item that someone else puts after the
split one gets `a1`, so it comes after both halves.

This holds for one Enter each. When one person presses Enter several times in an item before the other's change
arrives, only the first new item gets such a key from the item both split, so the later ones can still mix with the
other person's.

**Collisions.** Two replicas inserting at the same place at the same time pick the same key. Both
blocks are kept, ordered by id. When a later insert has to land between two blocks with the same
key, the binding gives that run of siblings fresh keys in the same transaction.

## Turning stored state into one tree

Concurrent edits can leave parent pointers that are not a tree. `src/placement.ts` turns any
stored state into the same tree on every replica:

| Stored state | Shown as | Why |
|---|---|---|
| Parent chain reaches a block that no longer exists | Not shown | The document was stored before removed containers were kept (#775), or a broken or hostile peer deleted the entry. Or someone undid the removal, which stores the container anew, and that still waits for an earlier update: an open editor keeps showing the block meanwhile. |
| Stored under a removed container | Where the container was, if there is text or other content in the block or below it; otherwise not shown | Whoever removed the container can't have seen the block in it, so it was not theirs to remove. See "Removed containers". |
| Block first seen without its `parent` key | Not shown until the key lands | An update that arrives before one it depends on can delete the old value while the new one waits. A block is always stored with a parent (`null` at the top), so a missing key is a value on its way, not the top level (where, for example, a table cell would be refused). A block already placed keeps its last position meanwhile. |
| Parent pointers form a cycle (A moved into B while B moved into A) | The cycle's smallest id is shown at the top level; the rest hang below it | No block is lost, and every replica breaks the cycle at the same block. The next local edit writes `parent: null` for that block so storage matches what is shown. |
| Deeper than `MAX_BLOCK_DEPTH` (the engine's limit; level 1 is the top) | Not shown | A block the local editor accepts shows on every replica, and a peer can store chains of any length without making the shown tree deeper. |
| A block with stored children, none of them shown | Not shown | See below. |
| A container of a type the schema knows, with no stored child (peers removed its last children at once) | Not shown | See below. |
| Stored under a block that can't hold blocks (a text block, an image) | Right after that block, at the same level | It would hide, or be hidden by, the block it is under. See below. |
| An id the engine refuses: empty, or starting with `$` | Not shown, nor anything stored under it | No editor can hold such a block, and Molat never writes one. See below. |
| Anything else | Under its stored parent | |

**Misplaced blocks.** A block stored under one that can't hold it has no order key among the blocks it
is shown with. It sorts by the key of the block it is stored under and then its own, compared one
after the other (`SortKey`): after that block, and after blocks split off it that share its key. Opening and
watching write nothing. The first local edit that needs a key next to it, or that moves, removes, splits
or merges the block it is stored under, stores it where it is shown.

**Blocks left out.** `readDoc` and the binding report the ids of blocks they leave out because of an
invalid id, with all blocks stored under them (`onLeftOut`), and the server logs them once per open
document (`document.blocks_left_out`). They stay stored: no local edit removes them.

**Containers left empty.** A container at level `MAX_BLOCK_DEPTH` whose children all sit past the
limit would be shown with no children, which the schema refuses. So a block that has stored
children but none shown is not shown either, and the same goes for the blocks above it that are
left without a shown child in turn (a chain with nothing else in it disappears whole). It is
decided from the stored state alone, so `readDoc`, every live replica and a replica joining later
agree, and the editor never gets a container the schema would refuse for this reason. The blocks
stay stored; as soon as a child shows (a move brings them within the limit, or a shown child is
added) the container and its subtree are inserted again, like any block that placement reveals.
A container of a type the schema knows that has no stored child left (peers removed its last
children at once, such as the cells of a table row deleted by two column deletes) is not shown
either, and the same goes for the blocks above it; it shows again once a child is stored in it.

The binding uses the same rule when it removes a container: one that already holds nothing (its blocks
were moved out or removed one by one, or it holds only such containers) keeps its entries, about 100 bytes for each block that held only blocks, and shows nowhere (putting a quote around two paragraphs and taking it off again adds 150 to 200 bytes to the document each time, a two-item list 390 to 490). A
block that a peer puts back into it at that moment brings it back instead of being lost with it: one person accepting
and another rejecting the move of a quote's only block does exactly that (#543). A container that
still holds something when it is removed is marked as removed instead (see "Removed containers"). Undoing the removal
writes the same id again; once a peer's block has brought the container back, that undo is refused, and so is the peer's undo of the move that did.
A refused undo is dropped, so the next one goes on to the edit before it.
The schema passed to `readDoc` and `bindYDoc` decides which types those are; with none, the
engine's default schema does (the one an editor created without a schema uses). This differs
(like the mark rules above) from the binding's other uses of the schema, where "no schema" means every type is allowed
anywhere. Other blocks with no stored child (atoms, text blocks, containers of types the schema
doesn't know, which the editor accepts empty) are not affected, and neither is the smallest block
of a parent cycle (it is shown at the top level, so it does not count as a child of its stored parent).
The engine refuses a local change that would leave a shown container with no children, so a local
edit never needs the binding to hide a container; only a peer's change can. Placement stays linear: each block is worked out once from its parent's
level and its children's results (`createPlacer`), and the recursion goes only through blocks
within the limit.

Removing a block deletes its entry and the entries of everything shown below it, except those of the
containers among them (see "Removed containers"). Joining one into another keeps its entry (see "Joined blocks").

**Removed containers.** One person removes a quote while another moves a paragraph into it: the paragraph is
stored under the quote, and nobody removed it. So the entry of a removed container stays, with `removed: true`
and only what places it: `type`, `kind`, `parent` and `order`. Its attrs, extra fields and suggestion are deleted. That
is about 120 bytes for each removed container (#775).
- A removed container is never shown, and with nothing stored under it nothing else about it is either. Only `true` counts,
  and only on a container; any other value is ignored.
- A block stored under one shows where the container was, in the nearest block around that place that takes one of
  its type (by the schema, or the engine's default one), otherwise at the top level, in the form described in
  "Blocks the schema doesn't allow". It sorts like a misplaced block (see above): by the container's key, then its own.
- It shows only when it has text, or a block such as an image or a line, in it or below it. An empty paragraph
  someone added, or the cells a new table column puts in a removed row, bring nothing back.
- Opening and watching write nothing. The first local edit that names the block, or one inside it, stores it where it is shown,
  so deleting its text later doesn't hide it. So does a local move of a block that the removed container is in:
  otherwise what shows beside that block would go along with it, or out of its list (#991).
- Undoing the removal writes the container anew, without the mark, and what others put in it is in it again. So is a
  block of its own that someone else removed at the same time and put back: the undo moves it in as it is by then.
- An undo that puts a container back removes what is still stored in it but shown to nobody, such as an item two people
  emptied together. The containers among that stay in the same way: someone else can be moving a block into one.
  Blocks with text or other content stay too, and show there or in the nearest place that takes them: nobody removed them.
- Blocks that were in the container when it was removed are deleted. Text someone types into one of those at the same
  time stays hidden: the removal wins.

**Emptied documents.** People can together remove or move away the last blocks, and the engine
refuses a document with none. When no block is shown, `readDoc` and every binding show a
placeholder instead (`placeholder.ts`, #737): one empty block of the schema's default type.
- It is not stored while nobody edits it. Opening or watching the document writes nothing.
- The first local operation that names it stores it, in the same transaction, as an ordinary block
  entry and shared text. Those items are written as a reserved Yjs client (2^32 or above, where Yjs
  never picks one) with fixed clocks, not as the person's client. So replicas that store it at once
  write the very same items, Yjs merges them, and what each person types lands in one text.
- The client and the block's id come from a hash of the block's type and attrs, the version of its
  stored form (`storedForm`) and a round. The round is the first whose client has written nothing,
  so a placeholder that was stored and removed is never used again, and one that was only shown is.
  A round is also passed over when something else is stored under its client, its block id or its
  text's key.
  **Anything that changes the stored items has to change `storedForm`**: two different contents under
  one client would leave replicas apart for good. The items also depend on the order in which Yjs
  writes a new `Y.Text` and `Y.Map`. That order is the same in every Yjs 13.6 release up to 13.6.33,
  so `@molat/sync` takes `~13.6.9`: check the pinned bytes in `emptied-doc.test.ts` before allowing
  another minor version. Every package here that depends on Yjs takes the same range. Releases before 13.6.9 lack an export `isSafePeerUpdate` needs
  (`Y.ContentDoc`), and Yjs 14 (pre-releases so far) does not work.
- The reserved client can be worked out by anyone. Someone who may edit can write something else
  under it and so make others' text in the placeholder go, as they could by deleting the text or by
  writing as any other client; it must only never make an editor throw.
- Updates Yjs holds back can be waiting for the placeholder's items. They stay held back while the
  edit stores it, and are applied right after in a transaction of their own, so the editor gets
  them as a peer's change (#754).
- It goes when another block is shown and it was not stored: after an undo of a removal, for example.
- A document that never had a block still reads as `{ blocks: [] }`; whoever opens it first writes its
  starting content. The two are told apart by the keys of removed entries, which Yjs keeps.
- Clients with different default blocks show different placeholders, and each one stored is a block.

**Re-inserting a removed id** (undo of `remove_block` or `merge_block`): blocks a peer put under a removed
container are in it again (see "Removed containers"). Under any other id, blocks stored there while it was removed are hidden,
and the insert deletes them in the same transaction, so they do not come back on other replicas while the
undoing editor never shows them.
If two replicas re-insert the same id at once, one entry wins in Yjs; the other replica's editor
gets `set_block` plus a full text replace for that block.

## Operations in, operations out

- **Local:** `binding.applyOperations(ops)` writes ops the editor has already applied, in one Yjs
  transaction. Every `Operation` type is supported.
  Text operations that follow one another on the same block are put together and written as one edit
  of its shared text, so thousands of them cost one walk over it. What is stored reads the same as
  writing them one at a time, but neighbouring review marks can share a record, and text or
  formatting that a later operation of the run undoes is never written. An operation that cuts
  or adds half of a character is written on its own.
- **Remote:** for every Yjs transaction the binding did not make, it emits a `Transaction` with
  `addToHistory: false`. It works from the Yjs events only and an index of where every block sits,
  so a remote keystroke costs one Y.Text delta, not a re-read of the document. Remote structural
  changes come out as `insert_block` (a new subtree in one op), `split_block`, `move_block` (with `from`),
  `remove_block` and `set_block` (with `previous`); text changes as `insert_inline`,
  `remove_inline`, `add_mark` and `remove_mark`. A new block that takes over text of a
  shown block comes out as a `split_block` (then a `move_block` when it belongs somewhere else, as
  after Enter in a list item), and a block whose text went to another block comes out as a
  `merge_block`, so carets, selections and undo steps follow the text. One change has at most 100
  splits of one block and 100 joins into one block (text a deletion took from both sides of a join is removed for
  each block on its own, as an undo of it puts it back); past that, new blocks arrive with their text
  and joined text is removed and inserted. A merge that copied the text (see the table above) also
  arrives as a removal and an insertion, and so does one of blocks that can't have the same things in their text,
  when either shows it in another form than stored (see "Blocks the schema doesn't allow"). Each shared text's delta is mapped onto its segments;
  other text that a boundary change hands from one block to another comes out as a removal from one
  and an insertion into the other. A shown text block whose segment itself changed (its
  entry names a new boundary, after two replicas re-inserted the same id) is removed and
  inserted again.
- **Out-of-order updates:** Yjs applies an update's deletions at once even when the update's new
  values must wait for an earlier update. A key can then be missing for a while; the binding keeps
  the last value it saw while Yjs holds updates back (`pendingStructs` or `pendingDs`), and reads
  such blocks again once it holds none. A key missing with nothing held back was deleted, as a server
  restore does with keys the snapshot lacks, and reads as missing at once (#627). So a live replica
  and a fresh load (`readDoc`, a new binding), which has no last value to keep, can show a block
  differently only while updates are held back. A kept `type` stays only while it fits where the
  block is shown (its parent allows it, it allows its children, and a container has at least one;
  types the schema doesn't know fit anywhere, also with no children). When it stops fitting, for example because the parent's new type landed first
  (a `bullet_list` retyped to `task_list` while its item's new `task_item` type still waits), the
  block shows as stored, with no type, as `readDoc` reads it, until its type arrives. A container
  left with no stored child is therefore shown, empty, only while its type is missing: when the type
  lands and no child has, it is hidden like any other container with no child.
  A block whose type the binding never saw shows with no type. A local split of it stores no
  `type` or `attrs` on the split-off block (the editor shows it the same), and a local attrs-only
  `set_block` on it stores only `attrs`, so the peer's type still wins. When the original's type
  lands, the binding writes the split-off block the same type and attrs and tells the editor.
  If the original is merged or removed first, or its type is not allowed where the split-off
  block is shown, the binding writes the schema's default block type and its default attrs
  instead (or the first text type the parent allows, when the parent refuses the default). An explicit empty type on such a block (the inverse of an operation) counts as no type.
  A block whose new `parent` waits keeps its last place only while its type may be there. When its
  type is stored and the last parent's stored type doesn't allow it (it was moved and retyped, and
  the type landed first), it is not shown, as `readDoc` has it, until its parent lands (#736).
  Removing a block locally while its `type` waits would lose that type: it lands in the removed
  entry. So the binding looks up the waiting type and attrs among the updates Yjs holds back
  (`heldBackValues`), and undoing the removal stores those instead of the ones the block showed, if
  the block's parent and children allow that type where it comes back. They may not: of a block moved
  and retyped at once, both wait, and undo puts it back under its old parent. Then the type it showed
  is stored, or, when it showed none, the first type of its kind that fits there. The lookup finds
  the value Yjs will end with, also when several people set it at once, as far as the updates it
  depends on were received.

## Blocks the schema doesn't allow

Two edits that are each valid can combine into something the schema refuses: a list becomes a task
list while someone adds a list item, or a paragraph becomes code while someone makes a word in it bold
(#748, #753). Yjs keeps both. Such a block is **shown in another form and stored as it was**.
Everyone works out the same form from what is stored (`src/shown-form.ts`), so `readDoc`, every editor, a
fresh load and the server's REST, MCP and exports show the same, and nobody writes anything for it.

| Stored | Shown |
|---|---|
| A type its parent (as shown) doesn't allow | The first type the parent allows of the same kind that can hold the same children. The parent comes first, so the rule runs down the tree |
| ... and there is none, or the block is an atom | No type (`""`), which an editor shows anywhere, read-only |
| A `kind` that is missing, or not the one its type has | What it holds decides: with text of its own it is a text block, else with blocks stored under it a container, else what its type is. The type is then judged by that kind |
| A type of another kind than the block's, or a required attr missing or refused by its `validate` | No type |
| Attrs the shown type can't have, or values it refuses | Left out |
| Marks the block's type can't have | Left out |
| A line break or a mention in a code block | A newline; `@` and the mention's label, or its id |
| Another inline item the schema has but not in this block | Its name in brackets, such as `[sticker]` |
| A type, mark or inline item the schema doesn't have | As it is |

When what a block holds or its stored `kind` changes that kind, an open editor gets the block taken out and put back,
since no operation changes a block's kind.

A text block whose stored text is missing gets one with the first edit to it. Of blocks with the same order key, those with
text come first, so when that would move it, the edit also gives it a key of its own (#767).

A block that fits where it is, which is nearly all of them, has no state for this and isn't changed.

**What is stored when someone edits such a block** is what they changed, and nothing else. The rest of the binding works in
what is stored; `applyShown` translates the editor's operations before they are applied, and
`sendStored` those for the editor. So:

- Typing in an item shown as a task stores the text. Ticking it stores `checked`. The type is stored only
  when they choose another one. When the list's type changes back, the item is what it was.
- Offsets are mapped past the line breaks and mentions that show as text, which are one long where they are
  stored. An edit inside a mention's name first stores the mention as that text; an edit beside it doesn't. Other
  editors, which show that text already, get only the difference, so carets in and beside the name stay.
- Splitting, joining, moving, or removing and undoing keeps the hidden parts (`removedForms` holds
  the last 1000 removed blocks that had any).

While a block's type is on its way, an open editor keeps the last one it saw (see "Out-of-order updates") and shows the
blocks inside it to match, where `readDoc` has no type for it yet and shows them as stored. A block in a removed container's
place can be somewhere else meanwhile too, as the types around it decide where it goes. They agree again when the type arrives.

When a change gives a block another form, the operations for it follow in the same transaction, after those of
the change: `set_block`, or removals and insertions in its text. The engine checks the schema at the end
of a transaction, so what comes in between may break it. Past 100 such operations in one block's text, the whole text is
replaced instead. The work is linear in the blocks and items whose form is looked at: those the change touched, and the
children of those whose type changed.

## Values from peers

Anyone in a room can write any Yjs value anywhere, so every value is read defensively
(`src/peer-json.ts`). Every replica refuses the same values, so they still converge.

- **Attrs** (block attrs, mark values, atom attrs) are walked with an explicit stack. An attribute
  is dropped when its value nests deeper than 64 levels, when the attrs hold more than 10,000 values
  in all, or when it is not plain JSON (a Y type, a class instance, BigInt, binary, NaN). The block,
  mark or atom keeps its other attributes. Yjs decodes a `__proto__` key as the object's prototype,
  so such attrs are not plain and are refused whole.
- **Normalized the same way everywhere.** Strings have lone surrogates replaced by U+FFFD (Yjs
  writes map values with TextEncoder), `-0` becomes `0`, and `__proto__` keys are dropped at any
  depth (lib0 decodes one as the prototype).
- **Local values are stored the same way**, so the writer's Y.Doc matches its peers' and a relay
  accepts its updates. Values past the limits are dropped from what is stored. The writer's editor
  still holds them until the document is read again, because the engine's schema is what should
  reject them. An attrs object's own `undefined` value is left out; `undefined` nested deeper
  refuses that attribute, since Yjs writes format values and embeds as JSON.
- **`canonicalJson`** uses an explicit stack, so it handles any depth, and writes non-JSON values as `null`.
- **Order keys** that are not order keys read as `""` and sort first. A local insert next to them
  gives them valid keys.
- **Presence** passes on only the actor's `kind`, `id`, `model` and `runId` (strings of at most 256
  characters), and a colour only if it is a hex colour, a name, or an `rgb()`/`hsl()`/`oklch()` call.
- **Relays must check updates.** Yjs writes format values and embeds with a recursive
  `JSON.stringify`, decodes other values with a recursive reader, and deletes nested Y types
  recursively. Deep JSON or a deep chain of nested types therefore makes a Y.Doc throw a stack
  overflow when it applies or encodes an update, before this package sees anything.
  `isSafePeerUpdate(update, { doc, maxBytes })` decodes an update once (linear) and returns false
  for:
  - an update over `maxBytes` (default `jsonLimits.maxUpdateBytes`, 512 KiB);
  - JSON past the attrs limits;
  - a Y type that isn't directly under a root, or that it can't place. Yjs leaves out the parent of
    an item that has a neighbour, so pass the document the update will be applied to: the check
    resolves a neighbour from the document when it already has that clock (Yjs skips the update's
    copy), and from the update otherwise. Without the document, a Y type must name a root as its
    parent and no state check runs;
  - with the document, an update that would leave pending structs: a client's block that starts
    above the document's state for that client, or an origin, right origin or parent that is
    neither in the document nor in an earlier-integrated struct of the same update (a circle of
    waiting structs counts as missing). Yjs parks such structs and merges them with whatever later
    fills the gap, so a struct that was checked is not necessarily the one that ends up in the
    document. A gated room therefore never holds pending structs. Linear: each struct is visited
    once;
  - a delete range of length zero, with or without the document (Yjs throws while applying it,
    after its listeners have run, and never writes one);
  - with the document, a delete range that ends above the clocks the document and the update's own
    block of that client hold (Yjs would park it as a pending delete set);
  - a client listed twice in one update, or whose clocks don't run on (Yjs keeps only one block);
  - a subdocument.

  A server should call it before applying or forwarding each update.

- **Refusal means resync.** An update refused for a gap or a missing origin is usually an honest
  one that overtook an earlier update (a lost message, a reordered relay, a reconnect that raced
  its catch-up). The relay closes the connection with a retry-later code (4500-4599; the offline
  connection's `closeRuleOf` already reconnects with backoff on those). On reconnect the normal
  handshake does the resync: the relay sends sync step 1 (its state vector), the client answers
  with sync step 2 (everything the relay lacks, which fills the gap), and the relay applies it
  because it is now complete. The client does not need to remember which update was refused.

## Known limits of this layout

- The follow-write that gives a split-off block its type is kept in memory, by the replica that
  split. If that replica closes before the original's type lands (or before the original goes
  away), nobody writes it, and the block stays without a type, which reads as `""`. This is one
  way the #249 symptom can still appear (re-inserting or pasting such a block is another, #378;
  this case is tracked as #386); the worst case is no longer a type the peers chose
  but a block that needs a retype. While the replica stays open, the worst case is the fallback:
  the schema's default block type if the parent allows it, else the parent's first allowed text
  type, else no type at all (the block is left as it is).
- A merge across two shared texts (more than `textCapacity` blocks, or blocks moved next to each
  other from elsewhere in the document) copies the text, so text typed into the merged block at the same time
  stays in that block, which then shows it next to the one it was joined into. Within one shared text nothing is copied.
- A merge that deletes the boundary of a removed block lying between the two segments reveals
  text a third replica typed into that removed block at the same time, in the merged block.
- Removed blocks leave their boundary embed behind (one item per removed text block), and every
  merge within a shared text leaves the original's end marker inside the result (one item per merge).
- Intent assumes each replica's updates arrive in the order it sent them, as over one connection.
  Yjs deletions carry no dependencies, so a network that reorders one sender's updates can show a
  split made after a merge before that merge (only one of a block without text: any other writes whose
  text it takes over, which the split waits for); a merge done in that state copies text and can put
  the split-off text out of reading order, and like any copying merge it can lose text typed into
  the merged block at the same time. Replicas still converge. One relay that holds the whole document
  and forwards each client's updates in order (a star, as apps/server) guarantees the order; peers that
  forward each other's updates (mesh setups) do not.
- A split-off block derives the original's key, so a concurrent insert between them makes the next
  local insert re-key that run, which writes the run's keys and clears their `sortsByText`; if a
  peer splits one of them at the same time, its new block can sort by key rather than by text.
  The same holds once a local move or merge has written a split-off block's key as its own.
- Replicas running a version from before `sortsByText` ignore it and sort split-off blocks by
  their stored key, so they can show a different block order than newer replicas after
  concurrent splits and merges. They also never clear the flag: when such a replica moves a
  split-off block (it writes only `parent` and `order`), the flag stays, newer replicas keep
  deriving the block's key from its text and ignore the move, and the two versions show a
  different order from then on, after one ordinary edit. Deploy server and clients together.
  Documents stored by that version read the same as before (no block has the flag).
- Concurrent inserts at one spot from two replicas interleave by block id, not by author.
- A block suggestion has one value budget for all of it, and a type change's `previous.attrs` sit
  three levels into it, so a suggestion whose previous attrs are near the attrs limits (deeper than
  61 levels, or close to 10,000 values) is stored as none, and its writer's editor drops it too.
- Replicas running a version from before #540 ignore the `suggestion` key: they show suggested
  blocks as accepted, and a block they re-insert (undo) comes back without it. Deploy
  server and clients together.
- Replicas running a version from before suggested moves (#543) read `move`, a removal with `moved` and an
  insertion with `holdsKept` as no suggestion they can resolve. They show the moved block in its new
  place, an ordinary empty paragraph in its former place, and a new quote or list as an ordinary one.
  They can't reject such a quote or list, so they can't remove the original text in it that way. If
  someone there removes the empty paragraph, rejecting the move later leaves the block where it is.
- Replicas running a version from before `contentHash` (#722) read a removal that has one as no suggestion: the
  block shows as an ordinary one there, and they can neither accept nor reject its removal. Opening such a
  document as JSON is refused there. Deploy server and clients together.
- Replicas running a version from before removed containers were kept (#775) ignore `removed`: they show such a container
  again when a block is stored under it, without its attrs, and hide it when nothing is. Deploy server and clients together.
- After a parent cycle is broken, a local move or removal of one of the cycle's blocks writes
  `parent: null` for the block shown at the top level. A concurrent move of that same block can
  lose to this write.
- The person who added a line break or a mention can't undo that one step while it shows as text
  (see "Blocks the schema doesn't allow"): undo changes nobody's text and reports a conflict. Their
  other steps still undo. An operation that replaces content in place would lift this (#770).
- Two people who edit inside one mention's name at the same time, while it shows as text, both store it as
  text: the name is there twice. Nothing is lost, and both editors show the same.
- An agent that gives such a block another type gets a reply worked out before the stored formatting shows
  again, so its hash doesn't match the next read. An edit with that hash is refused as a version conflict.
- Deleting text with hidden formatting and undoing that brings the text back without the
  formatting, since the editor never had it.
- Undoing the retype of a list fails when someone else has added an item to it since (#755).
- Replicas running a version from before #748 refuse a document that holds such blocks, as they
  always did. Deploy server and clients together.
