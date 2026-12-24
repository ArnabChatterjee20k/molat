// A block as a reader first builds it, before it is made to fit the schema and given ids.
import { COLUMN, COMMENT_MARK, DELETION_MARK, INSERTION_MARK, isAuthor, isMediaType, isReviewId, isTextRun } from "@molat/engine";
import type { AttrSpec, Block, BlockDefinition, BlockId, BlockSpec, BlockSuggestion, Doc, Inline, JsonValue, Mark, MolatError, Result, SchemaSpec } from "@molat/engine";
import { withoutBlockSuggestions } from "./block-suggestion.ts";
import { isPortableId, randomBlockId } from "./ids.ts";
import { hasAttrs, markKey, normalizeReadInlines, stableJson, withExtra, withMarks, withRunExtras, type Extra } from "./inline.ts";
import { hasUnsafeUrl } from "./url.ts";
import { own } from "./own.ts";
import { append } from "./append.ts";

export interface Draft {
  type: string;
  attrs?: Record<string, JsonValue>;
  content?: Inline[];
  children?: Draft[];
  /** Id path read from an id comment, outermost first. This draft is the path's anchor. */
  idPath?: string[];
  /** Suggestions read from the same comment, by how many levels above this draft their block is. */
  pathSuggestions?: ReadonlyMap<number, BlockSuggestion>;
  id?: BlockId;
  /** The pending suggestion on the block, already checked. */
  suggestion?: BlockSuggestion;
  extra?: Extra;
  /** For a line a custom block took: the paragraph it stays when the block's attrs or place don't fit the schema. */
  asText?: Draft;
  /** Set when the block before it is from the same line of text: an image, or what comes after one. */
  isContinued?: boolean;
}

export interface ReadOptions {
  /** Makes ids for blocks that have none. Defaults to short random ids. Collisions are retried. */
  readonly createId?: () => BlockId;
  /** The longest input to read, in UTF-16 code units. Longer input is a `too_large` error. Default 256 KiB: larger documents should be read in parts, or off the main thread with a larger limit. */
  readonly maxLength?: number;
  /**
   * The most parsing work to accept. More is a `too_large` error. For Markdown it is estimated by one pass over the
   * text (lines, line starts that are not plain text, and emphasis, link, table and tag delimiters); default 120000,
   * about 150 ms of parsing on a development machine; a 70 KB document with a link or emphasis every few words is
   * under it. For HTML it is the number of elements (each with the marks around it), attributes, comments and pieces of
   * text, and there is no default: set it along with a larger `maxLength`. Raise it for input you read off the main thread.
   */
  readonly maxWork?: number;
  /**
   * Keep `comment`, `insertion` and `deletion` marks and suggestions on blocks. Default false: readers drop them and keep the
   * text and the blocks (all but the empty blocks that only keep a moved block's former place), so input from anyone (paste, upload, REST, agents) never brings anchors or forged authors.
   * A deletion's text stays as plain text, so nothing is lost. This covers Molat Markdown's
   * `{++ ++}`, `{-- --}` and `{== ==}` spans too (SPEC.md §9). Pass true only for input that came
   * from our own writer (a round trip); even then, a mark whose thread id, suggestion id or author
   * doesn't pass the engine's checks is dropped.
   */
  readonly keepReviewMarks?: boolean;
  /**
   * HTML only: read blocks and inline atoms of types the schema doesn't know as what their tags and
   * text say. Default false: they are kept as unknown content. Pass true where unknown content can't
   * stay (a paste), so what they show isn't lost with them.
   */
  readonly readsUnknownByTag?: boolean;
  /**
   * Markdown only: the custom blocks of the schema. A paragraph of one line (at most 4096 characters) is offered to the
   * `fromMarkdown` of each atom block that has one, in order, before it becomes a paragraph; a block that returns
   * attrs takes the line. A block that throws or returns something that isn't a JSON object doesn't. HTML needs no
   * option: a custom block is read from its `data-type` and `data-attrs` whatever its definition.
   */
  readonly blocks?: readonly BlockDefinition[];
}

const defaultMaxLength = 256 * 1024;

/** How deep readers let a document nest (parsed tree levels); deeper input is a `too_deep` error. */
export const maxDepth = 200;

/** Thrown inside a reader to stop with an error; `readDoc` turns it into a failed Result. */
export class ReadFailure extends Error {
  readonly failure: MolatError;

  constructor(failure: MolatError) {
    super(failure.message);
    this.failure = failure;
  }
}

export function tooDeep(what: string): ReadFailure {
  return new ReadFailure({
    code: "too_deep",
    message: `${what} nests more than ${maxDepth} levels deep.`,
    fix: `Flatten the input so nothing nests more than ${maxDepth} levels.`,
  });
}

/**
 * Runs a reader over `input` and returns its document, or the error it stopped with. Never throws.
 * Checks `options.maxLength` first.
 */
export function readDoc(input: string, options: ReadOptions, read: () => Block[]): Result<Doc> {
  const maxLength = options.maxLength ?? defaultMaxLength;
  if (input.length > maxLength) {
    return {
      ok: false,
      error: {
        code: "too_large",
        message: `The input is ${input.length} characters long; the limit is ${maxLength}.`,
        fix: "Send the document in smaller parts, or raise the maxLength read option.",
        details: { length: input.length, maxLength },
      },
    };
  }
  try {
    return { ok: true, value: { blocks: read() } };
  } catch (error) {
    if (error instanceof ReadFailure) return { ok: false, error: error.failure };
    // Last resort: a stack overflow on input deeper than the checks above anticipated.
    if (error instanceof RangeError && /maximum call stack/i.test(error.message)) {
      return { ok: false, error: { ...tooDeep("The input").failure, details: { cause: error.message } } };
    }
    return {
      ok: false,
      error: {
        code: "unreadable",
        message: "The reader failed on this input. This is a bug in @molat/format, not a problem with the input.",
        fix: "Report the input that caused it. Meanwhile, try the other format (HTML or Markdown) or a smaller part of the document.",
        details: { cause: error instanceof Error ? error.message : String(error) },
      },
    };
  }
}

/** Whether `value` is plain JSON nested at most maxDepth levels, checked without recursion. */
export function isJson(value: unknown): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  const seen = new Set<object>();
  while (stack.length) {
    const { value: item, depth } = stack.pop()!;
    if (item === null || typeof item === "string" || typeof item === "boolean") continue;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) return false;
      continue;
    }
    if (depth >= maxDepth || !(Array.isArray(item) || isPlainObject(item)) || seen.has(item)) return false;
    seen.add(item);
    for (const child of Array.isArray(item) ? item : Object.values(item)) stack.push({ value: child, depth: depth + 1 });
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Fails with `too_deep` when drafts nest more than `maxDepth` levels, checked without recursion. */
function checkDraftDepth(drafts: readonly Draft[]): void {
  let level = drafts;
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > maxDepth) throw tooDeep("The document");
    const next: Draft[] = [];
    for (const draft of level) if (draft.children) append(next, draft.children);
    level = next;
  }
}

/** How many tables may nest in each other's cells; deeper input is a `too_deep` error. */
export const maxTableNesting = 16;

const cellTypes: ReadonlySet<string> = new Set(["table_cell", "table_header"]);
const columnToken = /^#(\d+)$/;

/**
 * Checks that tables nest at most `maxTableNesting` deep, and turns each cell's `column` into the
 * index of its column in its table (`#0`, `#1`, …): readers that don't know the columns' ids write
 * it that way, and one that does names the id the column was written with. A name that matches no
 * column is left as it is. Rows without cells go (see dropEmptyRows). Explicit stack, linear.
 */
function anchorTableCells(drafts: readonly Draft[]): void {
  const stack: { draft: Draft; tables: number; columns: ReadonlyMap<string, number> | undefined }[] = drafts.map((draft) => ({ draft, tables: 0, columns: undefined }));
  while (stack.length) {
    const { draft, tables, columns } = stack.pop()!;
    let depth = tables;
    let inner = columns;
    if (draft.type === "table") {
      if (++depth > maxTableNesting) {
        throw new ReadFailure({ code: "too_deep", message: `Tables nest more than ${maxTableNesting} levels deep.`, fix: `Flatten the input so tables nest at most ${maxTableNesting} levels.` });
      }
      const written = new Map<string, number>();
      let index = 0;
      for (const child of draft.children ?? []) {
        if (child.type !== "table_column") continue;
        const id = child.idPath?.[child.idPath.length - 1];
        if (id !== undefined && !written.has(id)) written.set(id, index);
        index++;
      }
      inner = written;
      dropEmptyRows(draft);
    } else if (inner && cellTypes.has(draft.type)) {
      const column = draft.attrs?.column;
      const index = typeof column === "string" && !columnToken.test(column) ? inner.get(column) : undefined;
      if (index !== undefined) draft.attrs = { ...draft.attrs, column: `#${index}` };
    }
    // Only a cell, or a block that holds others, has anything to check.
    for (const child of draft.children ?? []) if (child.children || cellTypes.has(child.type)) stack.push({ draft: child, tables: depth, columns: inner });
  }
}

/**
 * Takes the rows without cells out of a table, as the engine refuses them, and makes each cell that spans one shorter by it,
 * so the rows below stay where they are. Such a row is one whose every slot a merged cell from above covers. Linear.
 */
function dropEmptyRows(table: Draft): void {
  const rows = (table.children ?? []).filter((child) => child.type === "table_row");
  /** How many of the rows before each one are empty, and of all rows at the end. */
  const emptyBefore = [0];
  for (const row of rows) emptyBefore.push(emptyBefore.at(-1)! + (row.children?.length || row.content?.length ? 0 : 1));
  const empty = emptyBefore.at(-1)!;
  if (empty === 0 || empty === rows.length) return;
  rows.forEach((row, r) => {
    for (const cell of row.children ?? []) {
      const rowspan = cell.attrs?.rowspan;
      if (!cellTypes.has(cell.type) || !Number.isInteger(rowspan)) continue;
      const lost = emptyBefore[Math.min(rows.length, r + (rowspan as number))]! - emptyBefore[r + 1]!;
      if (lost > 0) cell.attrs = { ...cell.attrs, rowspan: (rowspan as number) - lost };
    }
  });
  let r = 0;
  table.children = table.children!.filter((child) => child.type !== "table_row" || emptyBefore[++r] === emptyBefore[r - 1]);
}

/**
 * Gives every draft an id, makes the drafts fit the schema, and returns the blocks. When nothing is left, that is one
 * empty block of the default type, as the engine refuses a document without blocks; none for `isPart`, a piece of a document.
 */
export function finishDrafts(drafts: Draft[], schema: SchemaSpec, options: ReadOptions = {}, isPart = false, continued?: Set<BlockId>): Block[] {
  const used = new Set<string>();
  // Readers check the input's nesting; these check what they built from it.
  checkDraftDepth(drafts);
  anchorTableCells(drafts);
  withReviewMarksChecked(drafts, options.keepReviewMarks === true);
  assignReadIds(drafts, used);
  let fitted = fitBlocks(options.keepReviewMarks === true ? drafts : withoutBlockSuggestions(drafts), schema.topLevel, schema);
  if (fitted.length === 0 && !isPart) fitted = fitBlocks([{ type: schema.defaultBlock, content: [] }], schema.topLevel, schema);
  checkDraftDepth(fitted);
  const createId = options.createId ?? randomBlockId;
  const freshId = (): BlockId => {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const id = createId();
      const { size } = used;
      if (used.add(id).size > size) return id;
    }
    throw new ReadFailure({
      code: "create_id_failed",
      message: "The createId read option returned 1000 ids in a row that the document already uses.",
      fix: "Pass a createId that returns a new unique id on every call, or leave it out to use random ids.",
    });
  };
  /** `columns` holds the ids of the columns of the table being built, so far. */
  const build = (draft: Draft, columns?: BlockId[]): Block => {
    const block: { id: BlockId; type: string; attrs?: Draft["attrs"]; content?: Inline[]; children?: Block[]; extra?: Extra; suggestion?: BlockSuggestion } = {
      id: draft.id ?? freshId(),
      type: draft.type,
    };
    if (hasAttrs(draft.attrs)) block.attrs = draft.attrs;
    const token = columns && cellTypes.has(draft.type) && typeof draft.attrs?.column === "string" ? columnToken.exec(draft.attrs.column) : null;
    if (token) {
      const id = columns![Number(token[1])];
      if (id !== undefined) block.attrs = { ...draft.attrs, column: id };
      else {
        const { column: _column, ...attrs } = draft.attrs!;
        if (hasAttrs(attrs)) block.attrs = attrs;
        else delete block.attrs;
      }
    }
    if (draft.content) block.content = draft.content;
    if (draft.children) {
      // A table's columns are known before any child is built, wherever they sit among the children.
      const tableColumns = draft.type === "table" ? draft.children.filter((child) => child.type === "table_column").map((child) => (child.id ??= freshId())) : columns;
      block.children = draft.children.map((child) => build(child, tableColumns));
    }
    if (hasAttrs(draft.extra)) block.extra = draft.extra;
    if (draft.suggestion) block.suggestion = draft.suggestion;
    if (draft.isContinued) continued?.add(block.id);
    return block;
  };
  return fitted.map((draft) => build(draft));
}

/** Whether a review mark has the attrs the engine requires of it: valid thread, or valid suggestion id and author. */
function isValidReviewMark(m: Mark): boolean {
  const attrs = m.attrs;
  if (!attrs) return false;
  if (m.type === COMMENT_MARK) return isReviewId(attrs.thread);
  return isReviewId(attrs.suggestion) && isAuthor(attrs.author);
}

const reviewMarkTypes: ReadonlySet<string> = new Set([COMMENT_MARK, INSERTION_MARK, DELETION_MARK]);

/**
 * Drops every `comment`, `insertion` and `deletion` mark from the drafts' text, keeping the text; with
 * `keep`, drops only those whose attrs are not valid. Runs under one marks array are filtered once.
 */
function withReviewMarksChecked(drafts: readonly Draft[], keep: boolean): void {
  const filtered = new Map<readonly Mark[], readonly Mark[]>();
  const marksWithoutReview = (marks: readonly Mark[]): readonly Mark[] => {
    let result = filtered.get(marks);
    if (!result) {
      result = marks.some((m) => reviewMarkTypes.has(m.type)) ? marks.filter((m) => !reviewMarkTypes.has(m.type) || (keep && isValidReviewMark(m))) : marks;
      filtered.set(marks, result);
    }
    return result;
  };
  const stack = [...drafts];
  while (stack.length) {
    const draft = stack.pop()!;
    if (draft.content) {
      draft.content = draft.content.map((inline) => {
        if (!inline.marks?.length) return inline;
        const marks = marksWithoutReview(inline.marks);
        if (marks === inline.marks) return inline;
        const { marks: _dropped, ...rest } = inline;
        return marks.length ? ({ ...rest, marks } as Inline) : (rest as Inline);
      });
    }
    if (draft.children) append(stack, draft.children);
  }
}

/**
 * Hands out the ids of each id path: the last id to the anchor, the one before it to the anchor's
 * parent when the anchor is its first child, and so on. The first block to claim an id keeps it. The
 * suggestions read with the path go to the same blocks.
 */
function assignReadIds(drafts: Draft[], used: Set<string>): void {
  const visit = (draft: Draft, ancestors: Draft[]): void => {
    if (draft.idPath) {
      let node: Draft = draft;
      let depth = ancestors.length;
      const suggestions = draft.pathSuggestions;
      const levels = Math.max(draft.idPath.length, suggestions ? Math.max(...suggestions.keys()) + 1 : 0);
      for (let level = 0; level < levels; level++) {
        const id = draft.idPath[draft.idPath.length - 1 - level];
        const suggestion = suggestions?.get(level);
        if (suggestion) node.suggestion ??= suggestion;
        // Ids that Markdown cannot write (and "$…", which the contract reserves) get a fresh id.
        if (id !== undefined && node.id === undefined && isPortableId(id) && !used.has(id)) {
          node.id = id;
          used.add(id);
        }
        const parent = ancestors[depth - 1];
        if (!parent || parent.children?.[0] !== node) break;
        node = parent;
        depth--;
      }
    }
    if (!draft.children) return;
    // One ancestor list for the whole walk: copying it for each child costs the depth per block.
    ancestors.push(draft);
    for (const child of draft.children) visit(child, ancestors);
    ancestors.pop();
  };
  const ancestors: Draft[] = [];
  for (const draft of drafts) visit(draft, ancestors);
}

/**
 * Makes a list of sibling drafts fit the schema, where `allowed` are the types the parent accepts
 * (null inside a block of unknown type, which holds whatever it holds). A block of a type the schema
 * doesn't know fits anywhere, as the engine has it.
 */
function fitBlocks(drafts: readonly Draft[], allowed: readonly string[] | null, schema: SchemaSpec, seen?: FittedBlocks): Draft[] {
  const result: Draft[] = [];
  for (const read of drafts) {
    const draft = read.asText && !fitsSchema(read, allowed, schema) ? { ...read.asText, ...(read.id !== undefined ? { id: read.id } : {}), ...(read.suggestion ? { suggestion: read.suggestion } : {}) } : read;
    if (isUnwrapped(draft, allowed, schema)) append(result, fitBlocks(draft.children!, allowed, schema, seen));
    else for (const fitted of fitBlock(draft, allowed, schema, seen)) place(fitted, allowed, schema, result);
  }
  return result;
}

/**
 * Whether what a draft holds takes its place because no parent here can hold it. Known before it is fitted, so what it holds is
 * fitted for where it goes: made to fit the draft first, it could be in containers that have no place here, and be lost with them.
 */
function isUnwrapped(draft: Draft, allowed: readonly string[] | null, schema: SchemaSpec): boolean {
  if (!draft.children || own(schema.blocks, draft.type)?.kind !== "container") return false;
  const way = wayInto(draft.type, allowed, schema);
  return !way.isAccepted && way.wrapper === undefined && !hasUnsafeUrl(draft.attrs);
}

/**
 * Adds a fitted draft to `into`, a list where `allowed` are the types accepted: as it is, wrapped, as what it holds, or as a
 * default block. Nothing is fitted again here: that would double the work at each level of nesting.
 */
function place(fitted: Draft, allowed: readonly string[] | null, schema: SchemaSpec, into: Draft[]): void {
  // One that was kept for its content in the parent it was fitted for can give way in this one.
  if (fitted.children && givesWay(fitted, allowed, schema)) {
    for (const child of fitted.children) place(child, allowed, schema, into);
    return;
  }
  const way = wayInto(fitted.type, allowed, schema);
  if (way.isAccepted) into.push(fitted);
  else if (way.wrapper) {
    const children: Draft[] = [];
    place(fitted, own(schema.blocks, way.wrapper)!.children!, schema, children);
    into.push({ type: way.wrapper, children });
  } else if (fitted.children) for (const child of fitted.children) place(child, allowed, schema, into);
  else if (fitted.content && way.takesDefaultBlock) into.push(asDefaultBlock(fitted, schema));
  // Nothing here takes it, even wrapped once: the containers it needs are added, so its text stays.
  else if (!fitted.content || fitted.content.length > 0) {
    const containers = way.containers ?? (fitted.content ? wayInto(schema.defaultBlock, allowed, schema).containers : undefined);
    if (!containers) return;
    let block = way.containers ? fitted : asDefaultBlock(fitted, schema);
    for (let i = containers.length - 1; i >= 0; i--) block = { type: containers[i]!, children: [block] };
    into.push(block);
  }
}

/** Whether a fitted block that lacks an attr and says nothing else holds only what has a place where `allowed` are accepted. */
function givesWay(fitted: Draft, allowed: readonly string[] | null, schema: SchemaSpec): boolean {
  if (fitted.attrs || fitted.extra || !lacksAttr(undefined, own(schema.blocks, fitted.type)?.attrs)) return false;
  return (fitted.children ?? []).every((child) => hasPlace(child, allowed, schema) || givesWay(child, allowed, schema));
}

/** How a block of one type gets into a parent. */
interface WayInto {
  /** The parent takes it as it is. */
  readonly isAccepted: boolean;
  /** The first container the parent accepts that can hold it. */
  readonly wrapper: string | undefined;
  /** The fewest containers, outermost first, that get it in: ones that lack no attr they require, or else any. */
  readonly containers: readonly string[] | undefined;
  /** Whether one of those lacks an attr: loading the document names it. */
  readonly isLacking: boolean;
  /** Whether its text can be a default block there. */
  readonly takesDefaultBlock: boolean;
}

/** Each schema's ways in, by the types a parent accepts and the block's type: asked for each block at each level it moves through. */
const waysInto = new WeakMap<SchemaSpec, Map<readonly string[] | null, Map<string, WayInto>>>();

/** How a block of `type` gets into a parent that accepts `allowed` (null: anything). */
function wayInto(type: string, allowed: readonly string[] | null, schema: SchemaSpec): WayInto {
  let byParent = waysInto.get(schema);
  if (!byParent) waysInto.set(schema, (byParent = new Map()));
  let byType = byParent.get(allowed);
  if (!byType) byParent.set(allowed, (byType = new Map()));
  let way = byType.get(type);
  if (way) return way;
  // Not remembered: a document can name any number of types the schema doesn't know.
  if (!own(schema.blocks, type)) return anyWay;
  const wrappers = (allowed ?? []).filter((name) => own(schema.blocks, name)?.kind === "container" && own(schema.blocks, name)?.children?.includes(type));
  const isLacking = (name: string): boolean => lacksAttr(undefined, own(schema.blocks, name)?.attrs);
  const complete = containersFor(type, allowed ?? noTypes, schema, (name) => !isLacking(name));
  way = {
    isAccepted: allowed === null || allowed.includes(type),
    // A column outside its layout, as in a copy of part of one, is just its blocks.
    wrapper: type === COLUMN ? undefined : wrappers.find((name) => !isLacking(name)),
    containers: complete ?? containersFor(type, allowed ?? noTypes, schema, () => true),
    isLacking: !complete,
    takesDefaultBlock: allowed !== null && allowed.includes(schema.defaultBlock) && own(schema.blocks, schema.defaultBlock)?.kind === "text",
  };
  byType.set(type, way);
  return way;
}

/** The shortest way down from `allowed` to a container that takes `type`, through containers that pass `isUsable`. */
function containersFor(type: string, allowed: readonly string[], schema: SchemaSpec, isUsable: (name: string) => boolean): string[] | undefined {
  const outer = new Map<string, string | undefined>();
  for (const name of allowed) if (isUsable(name)) outer.set(name, undefined);
  // A Map also visits what is added while it is read, so this goes level by level.
  for (const name of outer.keys()) {
    const spec = own(schema.blocks, name);
    if (spec?.kind !== "container") continue;
    if (spec.children?.includes(type)) {
      const path: string[] = [];
      for (let at: string | undefined = name; at !== undefined; at = outer.get(at)) path.unshift(at);
      return path;
    }
    for (const child of spec.children ?? noTypes) if (!outer.has(child) && isUsable(child)) outer.set(child, name);
  }
  return undefined;
}

/** A text block's text as a block of the default type. */
function asDefaultBlock(block: Draft, schema: SchemaSpec): Draft {
  return { ...block, type: schema.defaultBlock, attrs: {}, content: fitInlines(block.content!, own(schema.blocks, schema.defaultBlock)!, schema) };
}

/** A block of a type the schema doesn't know goes anywhere. */
const anyWay: WayInto = { isAccepted: true, wrapper: undefined, containers: undefined, isLacking: false, takesDefaultBlock: false };

const hasWay = (way: WayInto): boolean => way.isAccepted || way.containers !== undefined;

/** Whether a fitted draft can go where `allowed` are the types accepted, as it is, wrapped or as a default block, with nothing it says lost. */
function hasPlace(draft: Draft, allowed: readonly string[] | null, schema: SchemaSpec): boolean {
  const way = wayInto(draft.type, allowed, schema);
  if (way.isAccepted || way.wrapper !== undefined) return true;
  if (draft.children) return false;
  return draft.content?.length === 0 || (draft.content !== undefined && way.takesDefaultBlock) || (way.containers !== undefined && !way.isLacking);
}

/**
 * Whether a draft for a block the schema has can stay as it is: its parent takes the type, every attr passes its
 * `validate`, none is an unsafe URL and none that is required is missing.
 */
function fitsSchema(draft: Draft, allowed: readonly string[] | null, schema: SchemaSpec): boolean {
  const spec = own(schema.blocks, draft.type);
  if (!spec || (allowed !== null && !allowed.includes(draft.type)) || hasUnsafeUrl(draft.attrs)) return false;
  for (const [name, attr] of Object.entries(spec.attrs ?? {})) {
    const value = own(draft.attrs, name);
    if (value === undefined ? attr.default === undefined : attr.validate !== undefined && !attr.validate(value)) return false;
  }
  return Object.entries(draft.attrs ?? {}).every(([name, value]) => isJson(value) && (own(spec.attrs, name)?.validate?.(value) ?? true));
}

/**
 * What the blocks inside one that lacks an attr were made into, by what their parent accepts. They are fitted for its parent
 * and, when they have no place there, for the block itself; without this, that would double the work at each level.
 */
type FittedBlocks = Map<Draft, Map<readonly string[] | null, Draft[]>>;

/** One draft made to fit the schema, in a parent that accepts `allowed` (null: anything); zero or several drafts when its type had to be dropped or unwrapped. */
function fitBlock(draft: Draft, allowed: readonly string[] | null, schema: SchemaSpec, seen?: FittedBlocks): Draft[] {
  if (!seen || !draft.children) return fitBlockOnce(draft, allowed, schema, seen);
  let byParent = seen.get(draft);
  if (!byParent) seen.set(draft, (byParent = new Map()));
  let fitted = byParent.get(allowed);
  if (!fitted) byParent.set(allowed, (fitted = fitBlockOnce(draft, allowed, schema, seen)));
  return fitted;
}

/** What a block, or what is in it where it is unwrapped, is made into in a parent that accepts `allowed`: not placed yet, so what has no place can still be seen. */
function fitHeld(draft: Draft, allowed: readonly string[] | null, schema: SchemaSpec, seen: FittedBlocks | undefined): Draft[] {
  if (!isUnwrapped(draft, allowed, schema)) return fitBlock(draft, allowed, schema, seen);
  return draft.children!.flatMap((child) => fitHeld(child, allowed, schema, seen));
}

function fitBlockOnce(draft: Draft, allowed: readonly string[] | null, schema: SchemaSpec, seen: FittedBlocks | undefined): Draft[] {
  // URLs are checked here, after every reader, so attrs from data-attrs or JSON are checked too.
  if (hasUnsafeUrl(draft.attrs)) {
    const caption = draft.type === "image" || isMediaType(draft.type) ? own(draft.attrs, "caption") : undefined;
    if (typeof caption !== "string" || !caption.trim()) return [];
    // An image, a video, a sound or a file we refuse still leaves its caption.
    const held = fitBlock({ type: schema.defaultBlock, content: [{ text: caption }] }, allowed, schema);
    return held.every((child) => hasPlace(child, allowed, schema)) ? held : [];
  }
  const spec = own(schema.blocks, draft.type);
  const fitted: Draft = { type: draft.type };
  if (draft.id !== undefined) fitted.id = draft.id;
  if (hasAttrs(draft.extra)) fitted.extra = draft.extra;
  if (draft.suggestion) fitted.suggestion = draft.suggestion;
  if (draft.isContinued) fitted.isContinued = true;
  const attrs = fitAttrs(draft.attrs, spec?.attrs);
  if (attrs) fitted.attrs = attrs;
  if (spec && !attrs && !fitted.extra && lacksAttr(attrs, spec.attrs)) {
    // The engine refuses such a block, and it says nothing: what it holds takes its place. One with other attrs or
    // `extra`, or that can hold text the parent can't, is kept, so nothing is lost unseen: loading the document says what is wrong.
    if (draft.children) seen ??= new Map();
    const held = draft.children
      ? draft.children.flatMap((child) => fitHeld(child, allowed, schema, seen))
      : draft.content && draft.type !== schema.defaultBlock ? fitBlock({ type: schema.defaultBlock, content: draft.content }, allowed, schema) : [];
    const takesText = spec.kind === "text" || hasWay(wayInto(schema.defaultBlock, spec.children ?? noTypes, schema));
    if (!takesText || held.every((child) => hasPlace(child, allowed, schema))) return held;
  }
  if (!spec) {
    // A type the schema doesn't know is kept as it is, in the shape it was read in.
    if (draft.content) fitted.content = fitInlines(draft.content, anyContent, schema);
    else if (draft.children) fitted.children = fitBlocks(draft.children, null, schema, seen);
    return [fitted];
  }
  if (spec.kind === "text") {
    fitted.content = fitInlines(draft.content ?? textOf(draft.children ?? [], spec, schema), spec, schema);
  } else if (spec.kind === "container") {
    const children = draft.children ?? (draft.content ? [{ type: schema.defaultBlock, content: draft.content }] : []);
    fitted.children = fitBlocks(children, spec.children ?? noTypes, schema, seen);
    if (fitted.children.length === 0) {
      if (!spec.children?.includes(schema.defaultBlock)) return [];
      fitted.children = fitBlocks([{ type: schema.defaultBlock, content: [] }], spec.children, schema);
    }
  }
  return [fitted];
}

/** What a container that names no children accepts. */
const noTypes: readonly string[] = [];

/** What a block of unknown type may hold: any marks and atoms. */
const anyContent: BlockSpec = { kind: "text" };

/** The text of container drafts, for a text block: text blocks joined by hard breaks. */
function textOf(drafts: readonly Draft[], spec: BlockSpec, schema: SchemaSpec): Inline[] {
  const parts: Inline[][] = [];
  const collect = (draft: Draft): void => {
    if (draft.content) parts.push(draft.content);
    draft.children?.forEach(collect);
  };
  drafts.forEach(collect);
  const canBreak = schema.atoms.hard_break !== undefined && (!spec.atoms || spec.atoms.includes("hard_break"));
  return parts.flatMap((part, i) => (i === 0 ? part : [canBreak ? { type: "hard_break" } : { text: " " }, ...part]));
}

/** Whether an attr that `specs` requires (it has no default) is missing or not valid: the engine refuses what lacks one. */
export function lacksAttr(attrs: Readonly<Record<string, JsonValue>> | undefined, specs: Readonly<Record<string, AttrSpec>> = {}): boolean {
  return Object.entries(specs).some(([name, spec]) => {
    if (spec.default !== undefined) return false;
    const value = own(attrs, name);
    return value === undefined || spec.validate?.(value) === false;
  });
}

/** The attrs that fit: known ones with a valid value that is not the default, and the ones the schema doesn't know, kept as they are. */
function fitAttrs(attrs: Draft["attrs"], specs: BlockSpec["attrs"]): Draft["attrs"] | undefined {
  if (!attrs) return undefined;
  const kept: [string, JsonValue][] = [];
  for (const [key, value] of Object.entries(attrs)) {
    const spec: AttrSpec | undefined = own(specs, key);
    if (value === undefined || !isJson(value)) continue;
    if (spec?.validate && !spec.validate(value)) continue;
    if (spec && "default" in spec && stableJson(spec.default) === stableJson(value)) continue;
    kept.push([key, value]);
  }
  // fromEntries defines each name as its own property, so "__proto__" stays an attr.
  return kept.length ? Object.fromEntries(kept) : undefined;
}

/**
 * Inline content that fits a block of `spec` (anyContent inside a block of unknown type). Atoms
 * and marks the schema doesn't know are kept as they are; known ones the block doesn't allow are dropped. In a
 * block of unknown type the engine checks no attrs, so all but unsafe URLs stay as written.
 */
function fitInlines(inlines: readonly Inline[], spec: BlockSpec, schema: SchemaSpec): Inline[] {
  const fitted: Inline[] = [];
  const isUnknownBlock = spec === anyContent;
  const fit = markFitOf(spec, schema);
  for (const inline of withRunExtras(inlines)) {
    const marks = fitMarks(inline.marks ?? noMarks, fit, schema);
    if (isTextRun(inline)) {
      fitted.push(withExtra(withMarks({ text: inline.text }, marks), inline.extra));
      continue;
    }
    const atomSpec = own(schema.atoms, inline.type);
    if (hasUnsafeUrl(inline.attrs) || (atomSpec && spec.atoms && !spec.atoms.includes(inline.type))) continue;
    const attrs = fitAttrs(inline.attrs as Draft["attrs"], isUnknownBlock ? undefined : atomSpec?.attrs);
    if (!isUnknownBlock && lacksAttr(attrs, atomSpec?.attrs)) {
      if (typeof attrs?.label === "string" && attrs.label) fitted.push(withMarks({ text: attrs.label }, marks));
      continue;
    }
    fitted.push(withExtra(withMarks(attrs ? { type: inline.type, attrs } : { type: inline.type }, marks), inline.extra));
  }
  return normalizeReadInlines(fitted);
}

/** Each schema's mark types by their place in it, built once per schema rather than once per inline. */
const markOrders = new WeakMap<SchemaSpec, ReadonlyMap<string, number>>();

function markOrderOf(schema: SchemaSpec): ReadonlyMap<string, number> {
  let order = markOrders.get(schema);
  if (!order) {
    order = new Map(Object.keys(schema.marks).map((type, i) => [type, i]));
    markOrders.set(schema, order);
  }
  return order;
}

/**
 * Marks that fit, known types in schema order, then types the schema doesn't know (kept, as many as
 * there are). Of two known marks of one type, the inner (later) one wins unless the type allows
 * overlap. Of two types that exclude each other, the inner one wins too, so code in bold text stays
 * code. A mark the block doesn't allow is dropped.
 */
function fitMarks(marks: readonly Mark[], fit: MarkFit, schema: SchemaSpec): readonly Mark[] {
  if (marks.length === 0) return noMarks;
  let fitted = fit.lists.get(marks);
  if (!fitted) fit.lists.set(marks, (fitted = fitMarkList(marks, fit, schema)));
  return fitted;
}

const noMarks: readonly Mark[] = [];

/** What marks were made into in the text of one kind of block. Readers give all inlines under the same tags one array, and elements inside share its marks. */
interface MarkFit {
  readonly spec: BlockSpec;
  readonly lists: WeakMap<readonly Mark[], readonly Mark[]>;
  /** Null for a mark that is dropped. */
  readonly single: WeakMap<Mark, Mark | null>;
}

const markFits = new WeakMap<SchemaSpec, WeakMap<BlockSpec, MarkFit>>();

function markFitOf(spec: BlockSpec, schema: SchemaSpec): MarkFit {
  let bySpec = markFits.get(schema);
  if (!bySpec) markFits.set(schema, (bySpec = new WeakMap()));
  let fit = bySpec.get(spec);
  if (!fit) bySpec.set(spec, (fit = { spec, lists: new WeakMap(), single: new WeakMap() }));
  return fit;
}

/** One mark as it fits the block, or null when it doesn't. */
function fitMark(m: Mark, { spec, single }: MarkFit, schema: SchemaSpec): Mark | null {
  let fitted = single.get(m);
  if (fitted !== undefined) return fitted;
  fitted = null;
  const markSpec = own(schema.marks, m.type);
  if (!hasUnsafeUrl(m.attrs) && !(markSpec && spec.marks && !spec.marks.includes(m.type))) {
    const attrs = fitAttrs(m.attrs as Draft["attrs"], spec === anyContent ? undefined : markSpec?.attrs);
    if (spec === anyContent || !lacksAttr(attrs, markSpec?.attrs)) fitted = withExtra<Mark>(attrs ? { type: m.type, attrs } : { type: m.type }, m.extra);
  }
  single.set(m, fitted);
  return fitted;
}

function fitMarkList(marks: readonly Mark[], fit: MarkFit, schema: SchemaSpec): Mark[] {
  const order = markOrderOf(schema);
  /** Each type's turn, from the innermost out; undefined for one that a type further in excludes. */
  const turns = new Map<string, number | undefined>();
  /** The types that the marks kept so far exclude. */
  const excluded = new Set<string>();
  const kept = new Map<string, { mark: Mark; key: string; rank: number; turn: number; at: number }>();
  for (let at = marks.length - 1; at >= 0; at--) {
    const mark = fitMark(marks[at]!, fit, schema);
    if (!mark) continue;
    const { type } = mark;
    const markSpec = own(schema.marks, type);
    let turn = turns.get(type);
    if (!turns.has(type)) {
      const isExcluded = excluded.has(type) || markSpec?.excludes?.some((other) => turns.get(other) !== undefined);
      turn = isExcluded ? undefined : turns.size;
      turns.set(type, turn);
      if (!isExcluded) for (const other of markSpec?.excludes ?? []) excluded.add(other);
    } else if (markSpec && !markSpec.allowsOverlap) continue;
    if (turn === undefined) continue;
    const key = markKey(mark);
    kept.set(key, { mark, key, rank: order.get(type) ?? order.size, turn, at });
  }
  // Two keys can compare as equal though they differ, by characters that don't count in sorting.
  return [...kept.values()].sort((a, b) => a.rank - b.rank || a.key.localeCompare(b.key) || a.turn - b.turn || a.at - b.at).map(({ mark }) => mark);
}
