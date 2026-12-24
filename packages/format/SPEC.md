# Molat Markdown

Molat Markdown is CommonMark plus three GFM extensions (tables, task lists, strikethrough), where
every block can carry its id in an HTML comment. Agents read and write it like any Markdown; the
comments make every block addressable, and Markdown renderers hide them.

```md
# Groceries <!-- b:h1 -->

Buy these **today**: <!-- b:p1 -->

- [ ] Milk <!-- b:l1/i1/p2 -->
- [x] Eggs <!-- b:i2/p3 -->
```

`toMarkdown(doc, { ids: true })` writes this; `fromMarkdown(text, schema)` reads it back (as a `Result`) to the same
document, ids included, when the document's comments and suggestions are read with `keepReviewMarks` (§9).
Without `ids`, the output is plain Markdown.

## 1. Block ids

**Syntax.** `<!-- b:ID -->`, or a path `<!-- b:OUTER/…/INNER -->` when several blocks start on the
same line. An id is 1-64 characters from `A-Z a-z 0-9 _ -`. Spaces inside the comment are optional
when reading.

**Where it goes.** Each id comment belongs to an *anchor* block:

| Anchor | Placement |
|---|---|
| paragraph, heading, image, video_player, audio_player, file_download | end of the block's line: `Text <!-- b:p1 -->` |
| code block | after the info string on the opening fence: ```` ```ts <!-- b:c1 --> ```` |
| horizontal rule | on its own line right before it: `<!-- b:r1 -->` then `---` |
| empty paragraph | `<p></p> <!-- b:p1 -->` (Markdown has no empty paragraph) |
| block written with the fallback syntax (§4) | inside its opening comment |

The comment also holds what is suggested for the block, if anything: `<!-- b:p1 suggestion:{…} -->` (§9).

**Paths.** A container (list, list item, blockquote, table, row, cell) has no line of its own: it
starts where its first child starts. So the anchor's comment also names the containers that start
on its line, outermost first. Ids are matched from the inside out: the last id is the anchor's, the
one before it is the anchor's parent's (if the anchor is that parent's first child), and so on.
In the example above, `l1/i1/p2` is list `l1`, item `i1`, paragraph `p2`; the second item only needs
`i2/p3`.

**Reading is forgiving.**
- A block without an id gets a fresh one.
- An id that already appeared earlier in the text is ignored (the block gets a fresh id), so a copied
  line never creates a duplicate.
- A path longer than the chain of blocks starting on that line loses its extra outer ids; a shorter
  path leaves the outer containers to get fresh ids.
- An id comment on its own line attaches to the block right after it (used for rules, accepted for
  any block).
- An image inside a text becomes a block at its place, so one line can hold several blocks. A single id comment
  in it names the first of them; of several, each names the block it comes right after.
- An id outside the character set (from HTML, say, or one starting with `$`) is not kept. When
  writing, a path holds only the ids after the last such id, so the others still match.

**Why an HTML comment and not `{#id}`.**

| | `{#id}` trailing attribute | `<!-- b:id -->` |
|---|---|---|
| Hidden by renderers (GitHub, VS Code, CommonMark) | no: shown as text except in Pandoc/kramdown headings | yes |
| Valid on every block type (lists, code, rules, tables) | no standard placement | yes, with the placements above |
| Reads as metadata to a model | looks like content it may "fix" | an HTML comment is plainly not prose |
| Tokens, one 6-character id (cl100k, measured) | 9 | 9 |
| Tokens, three ids on one line | 26 (three attributes) | 20 (one path) |

The id itself costs most of the tokens, so the comment's syntax costs nothing extra, and paths make
list-heavy documents cheaper than one marker per block. The "reads as metadata" row is our reasoning,
not a measurement; the round-trip tests check that whatever an agent keeps, the reader matches.

## 2. Blocks

Names are the engine's default schema (issue 2) plus GFM tables.

| Block | Markdown |
|---|---|
| paragraph | text line; empty: `<p></p>` |
| heading (level 1-6) | `#` … `######` (ATX only when writing; setext is read) |
| blockquote | `> ` |
| callout (tone) | `> [!NOTE]` on the first line of a quote; see "Callout" below |
| toggle | `<details>` with a `<summary>`; see "Toggle" below |
| column_layout / layout_column | the fallback syntax, so other tools show the text of one column after the other; see "Columns" below |
| bullet_list / list_item | `- ` |
| ordered_list (start) / list_item | `1. ` (start from attrs.start) |
| task_list / task_item (checked) | `- [ ] ` / `- [x] ` |
| code_block (language) | fenced with backticks, info string = language |
| horizontal_rule | `---` |
| table_of_contents (depth) | `[TOC]`; see "Table of contents" below |
| chart (spec, csv) | fenced with backticks, info string `chart`; see below |
| math_block (tex) | the TeX between two lines of `$$`; see "Math" below |
| image (src, alt, title, width, height, align, caption) | `![alt](src "title")`; `<img …>` when it has any of the others, with `align` ("left", "center", "right") and `caption` in `data-attrs`: `<img src="a.png" width="320" data-attrs='{"align":"center","caption":"A cat"}'>` |
| video_player, audio_player (src, name, caption) | one line: `<video src="a.mp4" title="Take two" controls><a href="a.mp4">Take two</a></video>`, or `<audio …>`, with `title` for a given name and `caption` in `data-attrs`. The link shows where players don't |
| file_download (src, name, size, caption) | one line: `<a href="a.pdf" download="Report.pdf" rel="noopener" data-attrs='{"size":1200}'>Report.pdf</a>`, with a bare `download` when it has no name of its own. A name with control, invisible or direction-changing characters, slashes or more than 200 characters is written in its plain form, and exactly in `data-attrs` |
| table (table_column, table_row, table_cell) | GFM table when it fits (see "Tables" below); otherwise the fallback syntax |

**Callout.** A callout is a quote whose first line is `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or
`[!CAUTION]`, in any case, alone on the line, as GitHub writes its alerts. The marker is attrs.tone; an unset
tone is written `[!NOTE]`. A line with anything after the marker, and a marker for any other word, is a plain
quote. A quote whose own text starts with such a line is written with `\[!NOTE]`. The id comment goes on
the line before the quote. A callout with a tone that has no marker uses the fallback syntax. It is read
only when the schema has a `callout` container:

```md
> [!WARNING]
> Mind the **gap**.
>
> - Twice
```

**Math.** An inline equation is its TeX between dollar signs, `$E = mc^2$`, by the rule Pandoc uses, so
prices stay text:

- the opening `$` has a character other than white space right after it;
- the closing `$` has a character other than white space right before it, and no digit right after it;
- `\$` doesn't open or close one, and inside one it is part of the TeX;
- neither `$` is part of `$$`, and the TeX holds no backtick (these two are ours). The TeX is not read as
  Markdown: `$a_1 * b_2$` holds no emphasis;
- links, images, `<https://…>`, bare web and email addresses, HTML tags and complete review marks (§9) are
  read first (ours too). A `$` in an address, title, tag or image description is part of it, and no TeX runs into
  one or across a review mark. An equation may stand inside a suggestion or comment:
  `Costs $5, see [docs](https://a.b/items?$filter=x)` is text and a link.

`$5 and $10` is text: the second `$` has a space before it and a digit after it. The TeX ends within its
paragraph; a line break in it is written as a space. The writer puts `\` before a `$` in text only where
that text would read as an equation. TeX that this can't hold (empty, white space at either end, a line
break, a `$` without `\`, a backtick, what reads as a link, tag or review mark), or an equation with a digit or `$` after it,
is written as `<span data-atom="math">` (see §4).

Text with two dollar signs that fit this rule reads as an equation wherever it comes from: `$FOO$BAR` in a shell
line or `$AAPL/$MSFT` outside code. Write `\$` there.

An equation on its own is written with `$$` alone on the line before and after its TeX. It is also read from
one line, `$$x^2$$`. It ends at the first line that ends with `$$`. Without one before the next blank line,
before a line that starts a code fence, ends with a block's id comment or holds a review mark's `<<}`, or
before the list item or quote it is in ends, `$$` opens nothing: it is text, and a list, heading, table or
code block after it reads as usual. Its TeX is kept as written. The id comment goes on the line before. TeX
with a blank line, a line that starts a code fence or ends with an id comment, or `$$` or `<<}` in it uses the
fallback syntax. Both are read only when the schema has the `math` atom and the `math_block` block:

```md
Prices from $5 to $10, and $a^2 + b^2 = c^2$.

$$
\int_0^1 x^2 \, dx = \frac{1}{3}
$$
```

**Toggle.** A toggle is a container whose first child is its title, whatever block that is; the rest is what it
hides. It is written as `<details>`, with a text or heading title in `<summary>` as inline HTML, and Markdown between
blank lines after it. With ids, the toggle's comment goes on the line before and the title's id is its element's
`data-block-id`. An inline equation in the title is `<span data-atom="math">` with its TeX as code, not drawn. A toggle whose title is another kind of block, or has review marks or a suggestion on it, uses the
fallback syntax. Whether it is open is not in the document, so `open` is ignored. When reading, `<details>` goes with
the next `</details>` that closes it among the same siblings, whether or not blank lines come between; one that is
never closed holds only what its own HTML block does. It is read only when the schema has a `toggle` container:

```md
<details>
<summary>How do I <strong>undo</strong>?</summary>

Press **Ctrl+Z**.

</details>
```

**Table of contents.** The block says where the list of headings goes, not what is in it, so Markdown holds only
`[TOC]`, alone on its line, as several Markdown tools write it. `[toc]` and GitLab's `[[_TOC_]]` are read too, unless the text defines it as a link (`[toc]: https://…`).
`depth` is the deepest heading level listed; 3 when it isn't set. Any other depth uses the fallback syntax. A
paragraph that holds just that text is written `\[TOC]`. It is read only when the schema has the type. `toHTML` writes a
`<nav data-type="table_of_contents" data-rendition>` with the list as it is then, and gives each heading it lists an
`id` to link to; `fromHTML` ignores both and reads the block from its attributes.

**Columns.** Markdown has no columns, so they are written in the fallback syntax: comments other tools don't show, around
the blocks of each column in turn. A `column_layout` holds two to four `layout_column`s; another number, which two people editing at
once can leave, is written and read as it is. A `layout_column` outside a `column_layout`, and columns anywhere but at the top level,
read as the blocks in them. In HTML they are `<div>`s whose `style` puts them side by side:

```md
<!-- block:column_layout -->
<!-- block:layout_column -->
On the left.

<!-- /block:layout_column -->

<!-- block:layout_column -->
On the right.

<!-- /block:layout_column -->

<!-- /block:column_layout -->
```

**Chart.** A chart block (`@molat/charts`, attrs `spec` and `csv`) is a fence whose first line is
`JSON.stringify(spec)` and whose remaining lines are the data as CSV (`writeCsv`, line feeds):

````md
```chart <!-- b:c1 -->
{"version":1,"type":"column","x":"Region","y":["Sales"]}
Region,Sales
North,10
South,20
```
````

The reader makes the block with `readChartFence`: the spec line must be at most 65,536 characters and
nest at most 32 levels, `parseChartSpec` must accept it and `readCsv` must read the rest within the
charts package's limits (at most 262,144 characters of CSV). A fence that fails any of these, or any
fence in a schema without a `chart` block, is a plain code block with language `chart`, never an
error. Cells a spreadsheet would run as formulas (starting with `=`, `+`, `-`, `@`, a tab or a
carriage return) are written with a leading apostrophe by `writeCsv` and restored by `readCsv`. The
spec is read back as written, so fields this version doesn't know are kept. The CSV is written in
`writeCsv`'s normal form, so a CSV written some other way reads back normalised. A chart the fence
can't hold exactly (other attrs, a carriage return or NUL in a cell, a spec or data the charts
package refuses) is written in the fallback syntax instead, and a code block whose language is
`chart` is always written in it, so the two never mix up.

Lists are written tight. Two sibling lists of the same kind alternate markers (`-`/`*`, `1.`/`1)`)
so they don't merge into one. Soft line breaks read as a space.

### Tables

A table is anchored: `table_column` blocks (width, `header`, `align`), then rows, and each cell names
its column in `attrs.column`, with `colspan` and `rowspan` for merged cells, a header row as
`table_row` with `header`, and an optional `table_caption` first.

**Writing.** A table is written as a GFM pipe table exactly when GFM can hold all of it: a header
row first (`header` on the first row only), then body rows of `table_cell`s, every cell in its own
column and holding one paragraph, or images with at most one paragraph with text before, between and after
them (`One ![a](a.png) two`), columns with at most an `align` (written `:---`, `:---:`, `---:`),
and no spans, widths, header columns, caption or `extra`. Every other table is written whole in the
fallback syntax (§4): `table_caption`, `table_column`, `table_row` and cell blocks with their attrs as
JSON. With ids, a pipe table is preceded by its own id comment and one `<!-- cols:c1 c2 -->` line
with its columns' ids (`~` for an id Markdown can't write); each row's id and each cell's ids go in
the cell text as before (`<!-- b:row/cell/paragraph -->`), and in a cell with images every block's own id comes
right after it (`One <!-- b:row/cell/p1 --> ![a](a.png) <!-- b:i1 --> two <!-- b:p2 -->`). When a row with
images would not read back exactly (text next to an image that ends in a space, say), the table is written in the
fallback syntax. In the fallback syntax a cell's `column`
is the id of its column, or `#N` (N-th column, from 0) when ids are not written or the id isn't
portable.

**Reading.** A pipe table reads into an anchored table: the first row is the header row, a longer row
loses the cells past the header's width, a shorter one is padded with empty cells, and the alignment
row sets the columns' `align`. A table in the fallback syntax is read as written.

## 3. Inline

| Mark / atom | Markdown |
|---|---|
| bold, italic, strike, code | `**b**`, `*i*`, `~~s~~`, `` `c` `` |
| link (href, title) | `[text](href "title")` |
| underline, subscript, superscript, highlight | `<u>`, `<sub>`, `<sup>`, `<mark>` |
| hard_break | `\` at line end; `<br>` in headings, table cells, code and at the end of a block. A `\n` inside text is written as a hard break. |

When `**`/`*`/`~~` would not read back as the same marks (for example bold text that ends in a
space, or flanking punctuation), the writer uses `<strong>`, `<em>` and `<s>` instead. Reading
accepts all of these tags plus `<b>`, `<i>`, `<del>`, `<ins>`, `<code>`, `<a href>`, `<br>`.

Bare URLs are text, not links (GFM autolink literals are off): a URL inside plain text would
otherwise come back as a link. `<https://…>` autolinks and `[text](url)` are links. Reference-style
links and images are read and resolved.

## 4. Fallback syntax (lossless for anything else)

**Marks** Markdown can't express (unknown types, extra attrs, overlapping marks of one type):
`<span data-mark="TYPE" data-attrs='{"k":"v"}'>text</span>`. A known tag mark with attrs keeps its
tag: `<mark data-attrs='{"color":"#ff0"}'>`.

**Atoms** other than hard_break: `<span data-atom="TYPE" data-attrs='{"id":"u1","label":"Ann"}'>Ann</span>`.
The text inside is the `label` attr when there is one (so the line still reads well) and is ignored
when reading.

**`extra`** (fields from a newer client, kept and never interpreted): `data-extra='{"k":"v"}'` on a
mark's or atom's tag; a text run with `extra` is wrapped in `<span data-extra='…'>` inside its marks.

**Blocks** Markdown can't express (unknown types, attrs beyond the table above, `extra`, shapes
such as a table cell with two paragraphs):

```md
<!-- block:panel b:c1 {"tone":"info"} -->
The children of a container, in Molat Markdown.
<!-- /block:panel -->

<!-- block:aside text b:a1 {"tone":"info"} extra:{"rev":2} -->
The content of a text block.
<!-- /block:aside -->

<!-- block:embed b:e1 {"url":"https://…"} /-->
```

The opening comment holds, in this order: the type, `text` for a text block, the id path, the attrs
as JSON and `extra:` with the block's `extra` as JSON. The type is written bare when it uses only
`A-Z a-z 0-9 _ . : -`, and as a JSON string otherwise (`<!-- block:"my block" -->`). In the JSON,
`>` is written as `\u003e` so nothing in it can end the comment; in `data-attrs` and `data-extra`,
`&` and `'` are HTML entities. A text block whose content is plain multi-line text (code, math)
puts it in a fence between the comments, so its newlines stay newlines. Atom blocks use the
self-closing form. A list or table with an item, row or cell Markdown can't express is written
whole in this syntax.

`text` tells a reader that doesn't know the type what the block holds: with it, the block has
content; without it, children; self-closing, neither. For a type the schema knows, the schema
decides.

An opener pairs with the nearest following close of the same type that no inner opener has
claimed, as brackets do. An opener with no close reads as the self-closing form: it never takes
in the blocks after it.

JSON attr values are written exactly; text uses backslash escapes only where Markdown needs them
(`3 * 4`, `[1]`, `a | b`, `-5` and `Done!` are written as they are; `*a*`, `[a](b)` and `- a` aren't), and writing what was read
gives the same Markdown again. It uses `&#32;` for a leading or trailing space and `&#13;` for a carriage return. In a GFM table cell a `|`
is written `\|` in text, code spans and link targets, and `&#124;` in a tag's attributes. Code a span can't
hold (a carriage return, or in a cell a `\` right before a `|`) is written with `<code>`. In a code fence a
carriage return is a line ending, so it reads back as a line feed. A NUL character reads back as U+FFFD, as
CommonMark has it.

**Custom blocks** (`defineBlock`, passed as `blocks` to `toMarkdown` and `fromMarkdown`). Every custom
block, defined or not, can be written with the syntax above, which keeps its declared attrs and
`extra`; a block the reader's `blocks` doesn't list reads the same way, so it is never dropped.
With ids, a custom block is always written with it: it names the block's type, so a reader knows
which block it is whatever blocks it has, and keeps one it doesn't know as a block of unknown type.

Without ids, for people and other tools, an atom block with `toMarkdown` and `fromMarkdown` has a
second form: one line (at most 4096 characters) that is a paragraph of its own, e.g. a bare URL for
an embed. The writer uses the line only when `toMarkdown` gives one line that `fromMarkdown` reads back as
the block's attrs (defaults aside), that no other block in `blocks` reads as something else, that reads
as a paragraph of exactly that line where it stands, and the block has no content, children or
`extra`; otherwise it uses the syntax above. So a reader with the same blocks, in any order, or with
only some of them, never reads the line as another custom block. One with a block the writer didn't
have can: a line doesn't say which block wrote it.

The reader offers each single-line paragraph, with or without an id comment after it (files written
before ids meant the syntax above have one), in order, to the `fromMarkdown` of those blocks the schema has as atoms; a
throw, a result that isn't a JSON object, or a line over the limit means "not this block". What it
returns is checked like any attrs (the schema's `validate`, the URL checks of §7). The definition gets the line as written in the file, not as Markdown would read it (a backslash escape
or `&amp;` reaches it unchanged). The writer writes a paragraph of text that a block would read
as itself with its first character escaped (a backslash before punctuation, else a character reference) so it reads back as the same text, or, when a block still takes that line, as it is with a `<wbr>` after it: readers ignore that tag, and a line with a tag is never offered. An image that a block would read as itself is written as an `<img>` tag, which is never offered. Lines inside a text block written with the fallback syntax are its content and are never offered to blocks. A streaming read offers lines too,
to the blocks its `blocks` option names, and reads the same blocks as `fromMarkdown` does. One difference is left: a
link reference works only when its definition has arrived before it, in the text that is read with it.

## 5. Schema

Reading takes the schema and returns a document the engine loads for it. Names the schema doesn't
know (block, mark and atom types, attrs, from a newer client or a plugin this one lacks) are kept as
they are, as the engine keeps them, and so is `extra`; a client without a feature never deletes it.
For the names it knows:
- attrs equal to their default are omitted; invalid values are dropped;
- marks and atoms the block doesn't allow are dropped;
- a mark that lacks an attr its type requires is dropped (its text stays), an atom that does is read as its text, and
  what a block that does holds takes its place. An attr with a value its type refuses counts as missing. A block with
  other attrs or `extra`, or whose content its parent can't take, is kept, so nothing is lost unseen; the engine then
  refuses the document and names the block. In the text of a block of unknown type no attr is checked, as in the engine:
  marks and atoms stay as written, except for the URLs §7 refuses;
- a block of unknown type keeps the shape it was written in (see §4 and §6) and may sit anywhere,
  directly in a list, a table or a row included; what is inside it is read the same way;
- a child its parent doesn't allow is wrapped in the parent's first allowed child type when that
  works, or replaced by its own children;
- an empty container gets an empty default block when it allows one, and is dropped otherwise;
- input that holds no block at all (nothing, only comments, an empty table) reads as one empty default block, as the
  engine refuses a document without blocks. A streaming read gives no block for it, as it reads a part of a document;
- the marks on a run are ordered as the schema lists mark types, then marks of unknown types.

JSON needs no reader: `validateDoc(doc, schema)` checks a document from an agent or a store and
returns it unchanged, by the rules the engine loads a document with. It reports problems with known
names (types where their parent can't hold them, invalid attrs, required attrs that are missing (an
attr without a default; only an own property counts), wrong shapes), attrs and `extra` that are not
JSON or pass the engine's limits (§8), an empty document (`empty_doc`), a known container with no
children (`empty_container`), blocks nested deeper than the engine's 100 levels, and a document whose
objects and arrays nest deeper than the engine's whole-document limit, fields it doesn't define
included (both `too_deep`). Inside a block of unknown type it checks only the shape, as the engine
does. So a document it returns ok for is one the engine loads.

A few things are problems here although the engine loads them: a URL whose scheme is not allowed
(`unsafe_url`, §7), the same mark twice on a run (`duplicate_mark`), an empty text run
(`empty_text`) and block attrs that are `null`, `[]`, `0`, `""` or `false` (`invalid_attrs`); the
engine drops the empty runs, and the empty or falsy attrs, as it normalizes a document on load. A
document with a list that has a hole (a missing item) is refused, as in the engine (`has_hole`, at
the root). Attrs and `extra` past the engine's limits report only the first offending attr per node,
as the engine does, and no validator problems are reported for that node until it is fixed. The check takes time linear in the document.

## 6. HTML

`toHTML(doc)` writes semantic HTML (`p`, `h1`-`h6`, `ul`/`ol`/`li`, `pre><code`, `table`, …) with
`data-block-id` on every block, the same tag marks and atoms as §3, `data-attrs` for attrs HTML has
no attribute for, `data-extra` for `extra` (on blocks too), and `data-type` for block types with no
element. A block type with no element is written as the element its parent holds, so HTML parsers
keep it in place: `<li data-type>` in a list, `<tr data-type>` in a table, `<td data-type>` in a row.
Elsewhere it is a `<p data-type>` when it is a text block and a `<div data-type>` otherwise. Its
shape is in the markup: a text block written as anything but `<p>` has `data-text`; an empty element
is an atom block, unless it has `data-container` (a container with no children). Types are any
string, `""` included, and so are mark (`data-mark`) and atom (`data-atom`) types.

**Custom blocks.** `toHTML(doc, { blocks })` writes an atom block that has a `toHTML` as the usual element
(`data-type`, `data-attrs`) with `data-rendition` and, inside it, what `toHTML` returned, so other
readers see a rendering. `fromHTML` ignores the inside of an element with `data-rendition` (when the
schema has the type as an atom or doesn't know it) and reads the block from its attributes, so no
option is needed to read. The writer keeps a rendition only when it is at most 65,536 characters
of well-formed HTML nested at most 32 deep: tags from a short list (`a`, `p`, `div`, `span`, `img`, `code`, headings, lists,
…), double-quoted attributes, every tag closed in order, only the attributes `href`, `src`, `alt`, `title`, `lang`, `dir`, `width` and `height`, and
`href` and `src` passing the URL checks of §7. Otherwise, or if `toHTML` throws, the block is written
without it.

A `data-type` the schema doesn't know is kept as an unknown block only on an element with
`data-block-id`, as `toHTML` writes it. Other editors use `data-type` for their own names, so
elsewhere it is ignored and the element is read by its tag.

HTML copied from the editor names its blocks and marks (`data-type`, `data-mark`) but says some attrs
only as HTML does: a heading's level, a code block's language, the image in a `<figure>`, a link's
`href`. `fromHTML` reads those too, takes `header` in `data-attrs` of a `<tr>` or `<col>` as that row or
column being a header, and reads an inline atom without an attr its type requires as its text.
A block without children that lacks a required attr is read by its tag, so its text stays, and text
beside the image in a `<figure>`, other than its caption, follows the image. The spaces of inline elements
with `white-space: pre-wrap` are kept, as browsers copy part of a line. With the read option
`readsUnknownByTag`, used for pastes, types the schema doesn't know are read by tag too.

Equations are written as MathML inside their element, with the TeX in an `annotation`: `<span data-atom="math">`
in text and `<div data-type="math_block" data-rendition>` on their own. TeX Molat can't draw is `<code>` there, and so
are the equations after the first 10 million characters of MathML in one document.
A `<math>` element from elsewhere is read as an equation when it names its TeX in such an annotation (KaTeX,
Wikipedia and Pandoc write one), and as its characters when it doesn't or when the annotation
holds tags.

`fromHTML(html, schema)` reads it back losslessly, and cleans up pasted HTML from Word, Google Docs
and Notion: styles are dropped except what maps to a mark (`font-weight`, `font-style`,
`text-decoration`, `vertical-align`, background color on inline text → highlight (on a block it is
shading, so it is dropped), monospace font → code; of two marks that can't share text, the inner one
stays, so code in bold text is code), Word list
paragraphs (`mso-list`) become nested lists, Google Docs' `font-weight:normal` wrapper doesn't bold
the document, and comments, `<style>`, Office tags and NUL characters are dropped. What real apps copy, and the
document each must become, is in `test/fixtures/clipboard/`.

A highlight color must be a real CSS color (`#hex`, `rgb[a]()`, `hsl[a]()` or a named color, taken
from `background-color`, the color in the `background` shorthand, or `mso-highlight`). It is stored
as lower-case `#rrggbb` (or `#rrggbbaa`). White and fully transparent backgrounds are no highlight.

**Images.** `toHTML` writes an image with a caption or a place in the column as
`<figure style="text-align:center"><img …><figcaption>…</figcaption></figure>`, and any other as a bare
`<img>`. The id and the other attrs are on the `<img>`. `fromHTML` reads a `<figure>` with exactly one image
the same way, from any app: the place is its `text-align`, or a class such as `aligncenter` or
`image-style-align-right`, and the caption is the text of its `<figcaption>`. A caption is plain text, so
formatting and links in it are dropped. A `<figure>` holding anything else, or a caption holding more than
lines of text (a list, another image), is read as its blocks in order.

**Videos, sounds and files.** `toHTML` writes the same elements as Markdown has, with `<figure>` and `<figcaption>`
around one with a caption, and a file without a caption in a `<p>`. `fromHTML` reads any app's:

- `<video>` and `<audio>`, wherever they are, as a block: the address is their `src`, or that of the first `<source>`
  whose address is allowed, and the name is their `title`. What is inside is for browsers without players and is left
  out. Without an address that is allowed, they are read as what is inside. `autoplay`, `loop`, sizes and tracks aren't kept.
- `<a download>` as a file when it is all of a paragraph and its text is the file's name (with or without its size) or
  nothing. With an empty `download`, its text is the name. With other words or a picture in it, beside other text, or in
  a heading, it stays a link.

Markdown reads them the same way from a line that holds nothing else. A schema without these blocks reads the link.

**Tables.** `toHTML` writes an anchored table as `<table>` with `<caption>`, a `<colgroup>` of
`<col width align>` (one per column, with the column's id; `header` and any other attr in
`data-attrs`), a `<thead>` around the leading header rows (which also carry `header` in
`data-attrs`), `colspan` and `rowspan` on cells, `<th scope="col">` for cells of a header row and
`<th scope="row">` for cells of a header column (`data-type="table_cell"` says it is not a
`table_header`), and each cell's `column` in `data-attrs`. A table with an id (written by `toHTML`)
is read as written, nothing added; a table of older documents, without columns, reads as it was.

Any other `<table>` is read as a browser lays it out, into a rectangular anchored table: a cell takes
the next free slot after the spans from above; a span is clipped to the table and to the next cell;
a short row is padded with empty cells; `<thead>` rows, or a first row of only `<th>`, are header
rows; a column whose body cells are all `<th>` is a header column; `<col>` widths in pixels (the
`width` attribute or style), `<col>` or cell `align` and `text-align`, and the first `<caption>` are
kept; `font-weight` on a cell itself makes its text bold or not bold; other table markup is ignored.
A table with no cells is dropped.

`fromTSV(text, schema)` reads tab-separated plain text, as spreadsheets and databases copy it.
Neighbouring lines with tabs become a table when at least two of them have the same number of tabs;
shorter ones are padded with empty cells. Lines that all start with a tab are indented text, not a
table. A cell in quotes holds its line breaks (as hard breaks), tabs and doubled quotes; other quotes
stay as text. No row is taken for a header row. Every other line becomes a block of the default type,
tabs kept. The limits below apply, and text of more than 20,000 lines is `too_large`.

Reading limits (`too_large`): at most 1000 columns and 20,000 cells per table, counting the cells that
pad a ragged table and the slots spans cover, so a `rowspan` of a billion costs what the table has
(it is clipped to the table's rows). One read has at most 50,000 such cells in all its tables
together (`too_large`), so many small padded tables cannot add up to more. Tables nested in cells at most 16 deep (`too_deep`).

Whitespace collapses as in a browser unless the HTML came from `toHTML` (it has `data-block-id`), in
which case it is kept exactly.

## 7. URLs

URLs are checked against an allowlist, the same one as `isSafeLinkUrl` / `isSafeImageUrl` in
`@molat/engine`. Links (`href`, `url`): http, https, mailto, tel or relative. Images (`src`): http,
https, blob, relative, or a base64 `data:image/` URL of a raster type (png, jpeg, gif, webp, avif;
never SVG). The `src` of a video, a sound or a file takes no `data:` URL at all, and the `href` of an
`<a download>` is held to the same rule (`isSafeMediaSrc`). Control characters and whitespace are ignored when reading the scheme. The schema can't
mark an attr as a URL yet, so the attrs checked are those named `href`, `url` and `src` on any block,
mark or atom.

- Readers drop what fails, wherever it came from (a tag, `data-attrs` or fallback JSON): a mark
  (its text stays), an atom, or a block.
- Writers (`toMarkdown`, `toHTML`) drop the same things first, so their output is safe for a
  document that never went through a reader.
- `validateDoc` reports each one as `unsafe_url`.
- The checks see URLs with character references decoded (`javascript&#58;` is `javascript:`), and
  the Markdown writer escapes an `&` that would start a reference, so a URL reads back as written.

So `ftp:`, `file:` and `blob:` links come out as plain text.

## 8. Limits

Readers take time linear in their input, return `Result<Doc>`, and never throw. The errors are:

| code | when |
|---|---|
| `too_large` | the input is longer than the `maxLength` read option (default 256 KiB of UTF-16 code units; read larger documents with a larger limit, off the main thread), or, for Markdown, needs more parsing work than the `maxWork` read option allows (default 120000: roughly a few thousand list items, table rows or paragraphs, or 70 KB of prose with a link or emphasis every few words; prose in ordinary lines up to 256 KiB fits; a backend that writes Markdown it reads back checks the same estimate on save), or, for HTML, has more elements, attributes and pieces of text than `maxWork` when it is set, or a table has more than 1000 columns or 20,000 cells, or one read's tables have more than 50,000 cells together (padding and spans counted; §6 Tables) |
| `too_deep` | the input nests more than 200 levels (Markdown blocks, fallback blocks, HTML elements), or one Markdown line starts with more than 100 container markers (`- - - …`, `> > > …`; checked on every line, code blocks included), or tables nest more than 16 deep in each other's cells |
| `create_id_failed` | the `createId` option returned 1000 ids in a row that are already in use |
| `unreadable` | a bug in the reader; `details.cause` holds the original message |

**JSON in the input** (`data-attrs`, `data-extra`, the fallback comment) is used only when it is a
JSON object within the engine's limits for attrs (64 levels, 10,000 values); otherwise it is left
out and the block, mark or atom is read without it. The fallback comment's JSON is found by matching
brackets outside strings, in one pass, and nesting past that limit is never parsed.

`validateDoc` reports a `too_deep` problem at the block where it stops checking.

**Dense emphasis.** A paragraph, heading or table row whose text holds more than 1000 `*`, `_`
and `~` characters reads them all as literal text: the reader backslash-escapes them before
parsing, because pairing that many delimiters takes quadratic time. Code spans, HTML and autolinks
in it are unchanged, and link destinations read the same; a shortcut reference such as `[a_b]` in
such a block no longer matches its definition. `toMarkdown` never writes such a block: past the same count
it writes emphasis as `<strong>`, `<em>` and `<s>` and escapes every `_`, so its output reads back
exactly.

**Unclosed HTML.** In a paragraph, heading or table row, an inline `<!--`, `<?`, `<![CDATA[`,
`<!X` or `<tag` that has no closer after it is text whatever the reader does, but finding that out
means scanning to the end of the paragraph for each one. When a run of lines holds more than 8
`<`, the reader escapes those openers first, which reads the same and takes linear time. A `<` that
may start a `<…>` link destination is left alone up to 8 times per paragraph; past that it is
escaped too, so such a link reads as text. Molat's writer escapes literal `<` itself.

## 9. Comments and suggestions

The engine's default schema has three review marks: `comment` `{ thread }`, `insertion` and
`deletion` `{ suggestion, author }`. Input can come from anyone, so **readers drop them by
default**, and suggestions on blocks (`Block.suggestion`) with them: `fromHTML` and `fromMarkdown` keep the text and the
blocks and remove what marks them. What goes is the empty block that only keeps the former place of a moved block, and a container that holds nothing else. An insertion's text stays
as plain text, and so does a deletion's, so nothing is lost. By default, then, a reviewed passage
reads back with the old and the new text side by side (`a newoldc`). The drop matches the three mark
names in any schema, so a custom schema's own `comment` mark is dropped too unless the caller opts in. This holds for every syntax that can
carry a mark (`<span data-mark>`, `data-attrs`, `<ins data-suggestion>`, `<del data-suggestion>`,
`<span data-comment>`), also inside blocks of an unknown type.

Pass `{ keepReviewMarks: true }` to read back what our own writer wrote. Even then, a mark whose
thread id or suggestion id is not 1-64 of `A-Z a-z 0-9 _ -`, or whose author is not an `Actor`
(`kind` user, agent or system; `id`, `model`, `runId` 1-256 characters; no other keys), is dropped
with its text kept. So is a suggestion on a block that the engine's `isBlockSuggestion` refuses, or whose
earlier attrs hold a URL §7 refuses; the block stays. A kind of suggestion from a newer version is kept as it is.

**Writing.** `toHTML(doc, options)` takes `suggestions` as below, `"original"` by default. With
`"markup"` it writes suggested text as `<ins data-suggestion="s1" data-author='{"kind":"user","id":"ann"}'>`
and `<del …>`, which `fromHTML` reads back exactly with `keepReviewMarks`, and what is suggested for a block as JSON in `data-block-suggestion` on its element. It always writes comment
anchors, as `<span data-comment="t1">`. A plain `<ins>` or `<del>` (no `data-suggestion`) is still
underline and strike. `toMarkdown(doc, options)` takes:

| option | values | meaning |
|---|---|---|
| `suggestions` | `"original"` (default) | pending suggestions are not part of the document: it is written as if every one were rejected |
| | `"accepted"` | as if every suggestion were accepted |
| | `"markup"` | both texts stay, with their marks, ids and authors, as `{++…++}` and `{--…--}` spans, and so do suggestions on blocks (below) |
| `commentAnchors` | `false` (default) | the commented text is written plain |
| | `true` | anchors are written with their thread id, as `{==…==}` spans (below) |

Defaults depend on `ids`. Without it (plain export), `suggestions` is `"original"` and `commentAnchors`
is `false`. With `ids: true` (Molat Markdown, the agent format), `suggestions` is `"markup"` and
`commentAnchors` is `true`, so a document with suggestions or comments reads back exactly from
`toMarkdown(doc, { ids: true })` with `fromMarkdown(text, schema, { keepReviewMarks: true })`. Options
passed explicitly win over these defaults.

`"original"` and `"accepted"` cover suggestions on text and on blocks (new, split, joined, removed, moved and
retyped blocks). The writers get the document from the engine's `withSuggestionsResolved`, which runs what the
editor runs to reject or accept them all, so an export gives what the editor would. Two things differ. A suggestion
that can't be resolved, which only a document put together by hand has, is left out and its block stays where it is,
where the editor refuses. And a document left without any text block has no empty line added for typing.

**Suggestions on blocks.** With `"markup"` every block is written where it is now, and the comment that names it (§1)
says what is suggested for it, as the JSON of `Block.suggestion`:

```md
A line someone broke in <!-- b:p1 -->

two. <!-- b:p2 suggestion:{"kind":"split","suggestion":"s1","author":{"kind":"user","id":"ann"},"from":"p1"} -->

- New item <!-- b:l1/i1/p3 suggestion^2:{"kind":"insert","suggestion":"s2","author":{"kind":"user","id":"ann"}} -->
```

- `suggestion:` is on the block the comment is on, `suggestion^1:` on the one it is the first child of, `suggestion^2:`
  on the one around that, as the ids of a path go outwards. Here the list `l1` is new. Each has its own token.
- In the fallback syntax (§4) the tokens come last in the opening comment, after `extra:`.
- In the JSON, `<`, `>`, `&`, `|`, `` ` ``, and `"` and `\` inside a string are written as `\u` escapes, so the
  comment holds in a table cell and on a code fence's line.
- The empty block that keeps a moved block's former place is written too, as `<p></p>`: rejecting the move needs it.
- Without `ids`, the blocks with a suggestion and the blocks a suggestion names still have their comment.
- A comment with anything else in it is not an id comment. A token whose JSON is not a valid suggestion is left out.

**Syntax in Molat Markdown.** Suggestions and comment anchors are CriticMarkup spans, each followed
at once (no space) by a suffix `{>>…<<}` that carries the ids:

```md
a {++new++}{>>s:s1 a:user:ann<<}{--old--}{>>s:s1 a:agent:claude m:claude-1 r:run7<<} text {==anchored==}{>>t:t1<<}.
```

| span | mark | suffix |
|---|---|---|
| `{++text++}` | `insertion` | `s:ID a:AUTHOR` |
| `{--text--}` | `deletion` | `s:ID a:AUTHOR` |
| `{==text==}` | `comment` | `t:ID` |

- `ID` is a suggestion or thread id: 1-64 of `A-Z a-z 0-9 _ -`.
- `AUTHOR` is `KIND:ID` (kind `user`, `agent` or `system`; id one word of `A-Z a-z 0-9 _ . @ + -`),
  then optionally ` m:MODEL` and ` r:RUNID` (one word each, in that order). An author with any field
  that is not one word (a space, or anything else) is written as JSON instead, with `<`, `>` and `|`
  as `\u003c`, `\u003e` and `\u007c`: `a:{"kind":"user","id":"Ann Lee"}`. The reader accepts both
  forms, and the writer always picks the same one: JSON only when it must.
- A span holds inline content (other marks, links, hard breaks, atoms); a mark spanning bold text is
  `{++a **b** c++}{>>…<<}`. Spans of one kind nest; spans of different kinds may overlap
  (`{++a{--b++}{>>…<<}c--}{>>…<<}` is an insertion and a deletion that share `b`). Two marks on the
  same text are two spans, one inside the other, written in the order the writer opens them.
- A mark that the syntax cannot hold (other attrs or `extra`, a suffix over 2048 characters) is
  written with the HTML fallback of §4 instead; the reader reads both.

**Reading.** A span is recognized when it is complete: an opener, the closer of the same kind that
nearest follows it (a stack per kind, so nesting is exact), and a suffix that is valid for that kind
(`t:` for `{==`, `s:` and `a:` for the other two, ids and author passing the checks above).
Anything else is plain text: an opener with no closer, a closer with no opener, a closer without a
suffix, a suffix with an invalid id or author, so `{++x++}` written by another tool, with no suffix,
stays as typed. Code spans, code blocks, HTML tags, autolinks and backslash-escaped characters
hold no spans. A span lives in one paragraph, heading or table cell: it never reaches across a blank
line or a cell.
Without `keepReviewMarks` the spans are read as everywhere else in this section: the braces and the
suffix go and the text stays, so `{++new++}{>>…<<}` reads as `new` and a deletion's text stays too.
With it, the spans become marks.

The writer escapes what would be read as a span: `{>>` is always written `\{>>`. When it writes spans
(`suggestions: "markup"` or `commentAnchors`), it also escapes a `{` that could join a neighbouring
span: one followed by `++`, `--` or `==`, or by one or no such character at the end of its text; the
same holds in link destinations and titles, where a backtick and a `<` that could start a tag are escaped too. Text reads back as written.

**Limits.** The reader finds spans in one pass per paragraph: openers wait on a stack of at most 200
per kind (more are text), and a suffix is looked for with cursors that only move forward and may not
hold another `{>>`, so input with thousands of unmatched openers, closers or `{>>` takes linear time.
A suffix longer than 2048 characters or reaching a line break is not a suffix. Nesting past 200 open
review marks or tags in one paragraph is ignored beyond the limit, like HTML tags (§8).
