# How a Molat document is stored in a Y.Doc

`@molat/sync` keeps an editor's Molat `Doc` and a Yjs `Y.Doc` in step. This file is the storage
format: anything that reads or writes the Y.Doc directly (the server, importers, tests) must follow it.

## Shape

```
Y.Doc
└── getMap("blocks"): Y.Map<BlockId, Y.Map>     every block, flat, keyed by its id
    └── <block id>: Y.Map
        ├── type:    string                     block type, e.g. "paragraph"
        ├── attrs:   JSON object                all attrs ({} when none)
        ├── kind:    "text" | "container" | "atom"   written once, never changes
        ├── parent:  BlockId | null             null = top level
        ├── order:   string                     fractional order key among siblings
        └── content: Y.Text                     text blocks only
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
  The schema decides kind per type; storing it means the Y.Doc can be read without the schema.

## Text: `content`

One `Y.Text` per text block. Offsets match Molat offsets exactly: text counts UTF-16 code units
and each inline atom is one embed, length 1.

- **Marks are formatting attributes.** Key = mark type, value = the mark's attrs, or `true` when it
  has none. So a second mark of the same type replaces the first (links, bold).
- **Marks whose spec has `allowsOverlap`** (e.g. comments) use one key per attrs value:
  `type + "\u001f" + canonical JSON of attrs`. Two comments on the same text are two keys, so both
  survive concurrent adds, and `remove_mark` with `attrs` clears only the matching key.
- **Inline atoms are embeds**: `{ type, attrs? }`, with their marks as formatting attributes.
- Inserted text always carries an explicit attribute set, so it never picks up marks from its
  neighbours; marks are exactly what the operation said.
- **Marks that exclude each other.** `add_mark` removes conflicting marks (its `excludes`, and
  types that exclude it) on its range. Two replicas can still add `bold` and `code` to the same
  text at once, and both are stored. The text then shows only one, the same on every replica: the
  mark whose spec excludes the other, or on a tie the smaller type name. Remote changes that
  touch such marks are sent as `remove_mark` + `add_mark` for the range, from what the text shows,
  and a local `remove_mark`, or an `add_mark` that clears a conflicting mark, also clears hidden
  marks on its range so they never reappear.
  Because of this, `readDoc` and `bindYDoc` take the schema; pass the same one to both.

## Order keys

Siblings sort by `order` (plain string comparison), then by block id when two keys are equal.
Keys are base-62 strings with a length-prefixed integer part and an optional fraction
(`src/order-key.ts`, our own, ~100 lines): appending or prepending only bumps the integer (4
characters cover millions of appends), and there is always a key between two different keys.
Repeated inserts at the same spot grow a key by about one character per five inserts, the known
worst case of fractional keys.

**Collisions.** Two replicas inserting at the same place at the same time pick the same key. Both
blocks are kept, ordered by id. When a later insert has to land between two blocks with the same
key, the binding gives that run of siblings fresh keys in the same transaction.

## Turning stored state into one tree

Concurrent edits can leave parent pointers that are not a tree. `src/placement.ts` turns any
stored state into the same tree on every replica:

| Stored state | Shown as | Why |
|---|---|---|
| Parent chain reaches a block that no longer exists | Not shown | A delete of a container wins over a concurrent insert or move into it. |
| Parent pointers form a cycle (A moved into B while B moved into A) | The cycle's smallest id is shown at the top level; the rest hang below it | No block is lost, and every replica breaks the cycle at the same block. The next local edit writes `parent: null` for that block so storage matches what is shown. |
| Anything else | Under its stored parent | |

Removing a block deletes its entry and the entries of everything shown below it.

**Re-inserting a removed id** (undo of `remove_block` or `merge_block`): blocks a peer put under
that id while it was removed are stored but hidden. The insert deletes them in the same
transaction, so they do not come back on other replicas while the undoing editor never shows them.
If two replicas re-insert the same id at once, one entry wins in Yjs; the other replica's editor
gets `set_block` plus a full text replace for that block.

## Operations in, operations out

- **Local:** `binding.applyOperations(ops)` writes ops the editor has already applied, in one Yjs
  transaction. Every `Operation` type is supported.
- **Remote:** for every Yjs transaction the binding did not make, it emits a `Transaction` with
  `addToHistory: false`. It works from the Yjs events only and an index of where every block sits,
  so a remote keystroke costs one Y.Text delta, not a re-read of the document. Remote structural
  changes come out as `insert_block` (a new subtree in one op), `move_block` (with `from`),
  `remove_block` and `set_block` (with `previous`); text changes as `insert_inline`,
  `remove_inline`, `add_mark` and `remove_mark`. A remote `split_block` or `merge_block` arrives as
  the equivalent insert/remove plus text ops.
- **Out-of-order updates:** Yjs applies an update's deletions at once even when the update's new
  values must wait for an earlier update. A key can then be missing for a while; the binding keeps
  the last value it saw until the new one arrives.

## Known limits of this layout

- `split_block` copies the tail into a new block and deletes it from the original. Text typed into
  that tail concurrently stays in the original block; two concurrent splits of one block duplicate
  the text after the later offset.
- `merge_block` copies the merged block's text; text typed into it concurrently is lost with it.
- Concurrent inserts at one spot from two replicas interleave by block id, not by author.
- After a parent cycle is broken, a local move or removal of one of the cycle's blocks writes
  `parent: null` for the block shown at the top level. A concurrent move of that same block can
  lose to this write.
- Constraints that depend on block types and two operations together (marks or atoms a block
  type does not allow after a concurrent type change, a child type a container does not allow)
  are not repaired here. That is schema normalization, which belongs to the engine. The same goes for a block shown at the top
  level after a cycle when its type is not in `topLevel`.
