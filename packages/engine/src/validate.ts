import type { Touched } from "./apply-operation.ts";
import { isValidBlockId } from "./apply-operation.ts";
import type { Schema } from "./create-schema.ts";
import { blockOf, MAX_BLOCK_DEPTH, siblingsOf, treeHeight } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import { isTextRun } from "./model.ts";
import type { Attrs, Block, BlockId, Doc, Inline, JsonValue, Mark } from "./model.ts";
import type { MolatError, Result } from "./operation.ts";
import { findAttrsProblem, isPlainObject, MAX_ATTR_NESTING, nestingProblem, MAX_ATTR_VALUES, MAX_NESTING, ownValue } from "./json.ts";
import type { AttrsProblem } from "./json.ts";
import { fail, ok } from "./result.ts";
import { isBlockSuggestion, isUnknownBlockSuggestion } from "./review.ts";
import type { AttrSpec } from "./schema.ts";

/** A value as JSON for an error message; never throws (BigInt, cycles). */
function shown(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return "(not JSON)";
  }
}

function violation(message: string, fix: string, details: Record<string, unknown>): MolatError {
  return { code: "schema_violation", message, fix, details };
}

/**
 * `extra` (fields from a newer client) is kept as it is, but must be a JSON object when present,
 * with the same limits as attrs (findAttrsProblem).
 */
function checkExtra(where: string, extra: unknown, details: Record<string, unknown>): MolatError | null {
  if (extra === undefined) return null;
  if (!isPlainObject(extra)) return violation(`${where} has extra that is not an object.`, "Pass extra as a JSON object, or leave it out.", details);
  return checkAttrs(`${where} (extra)`, undefined, extra as Attrs, details);
}

/**
 * The first problem with an inline item's shape, or null: it must be a { text } run or a { type }
 * atom, and its marks, when present, a list of { type } objects. Checked before anything reads
 * the item's fields, so a malformed item fails with schema_violation, never a TypeError.
 */
function inlineShapeError(block: Block, inline: unknown, details: Record<string, unknown>): MolatError | null {
  const fix = "Use { text, marks? } runs and { type, attrs? } atoms.";
  if (!isPlainObject(inline)) return violation(`Block "${block.id}" content has an item that is not an object.`, fix, details);
  const item = inline as { text?: unknown; type?: unknown; marks?: unknown };
  if (typeof item.text !== "string" && typeof item.type !== "string") return violation(`Block "${block.id}" content has an item with neither text nor type.`, fix, details);
  if (item.marks === undefined) return null;
  if (!Array.isArray(item.marks)) return violation(`Block "${block.id}" content has marks that are not a list.`, "Pass marks as an array.", details);
  for (let i = 0; i < item.marks.length; i++) {
    const mark: unknown = item.marks[i];
    if (!isPlainObject(mark) || typeof mark.type !== "string") return violation(`Block "${block.id}" content has a mark without a type.`, "Use { type, attrs? } marks.", details);
  }
  return null;
}

/**
 * Inside a block of unknown type only the shape is checked: inlines are { text } runs or { type }
 * atoms, marks are { type }, and attrs and extra are objects within the attr limits.
 */
function checkOpaqueContent(block: Block, content: readonly unknown[]): MolatError | null {
  for (const [index, inline] of content.entries()) {
    const details = { blockId: block.id, index };
    const shapeError = inlineShapeError(block, inline, details);
    if (shapeError) return shapeError;
    const item = inline as { text?: unknown; type?: unknown; attrs?: Attrs; marks?: readonly Mark[]; extra?: unknown };
    const error = checkExtra("An inline", item.extra, details) ?? (typeof item.text === "string" ? null : checkAttrs(`Atom "${String(item.type)}"`, undefined, item.attrs, details));
    if (error) return error;
    for (const mark of item.marks ?? []) {
      const markError = checkExtra(`Mark "${mark.type}"`, mark.extra, details) ?? checkAttrs(`Mark "${mark.type}"`, undefined, mark.attrs, details);
      if (markError) return markError;
    }
  }
  return null;
}

function attrsError(where: string, problem: AttrsProblem, details: Record<string, unknown>): MolatError {
  const name = problem.attr;
  const at = { ...details, attr: name };
  if (problem.reason === "too_deep") return { code: "too_deep", message: `${where} has attr "${name}" nested deeper than ${MAX_ATTR_NESTING} levels.`, fix: "Use a flatter attr value.", details: at };
  if (problem.reason === "too_large") return { code: "too_large", message: `${where} has attrs holding more than ${MAX_ATTR_VALUES} values in all (found in "${name}").`, fix: "Use smaller attr values.", details: at };
  return violation(`${where} has attr "${name}" that is not plain JSON (a non-finite number, undefined, or a class instance).`, "Use only strings, finite numbers, booleans, null, plain objects and arrays.", at);
}

// Names the schema doesn't know (block, mark and atom types, attrs) are not errors: such content
// is kept as it is (see findUnknownContent). Only values of known names are checked.
function checkAttrs(where: string, specs: Readonly<Record<string, AttrSpec>> | undefined, attrs: Attrs | undefined, details: Record<string, unknown>): MolatError | null {
  if (attrs !== undefined) {
    if (!isPlainObject(attrs)) return violation(`${where} has attrs that are not a plain object.`, "Pass attrs as a JSON object.", details);
    // Checked here, on load and on every transaction alike, so a document operations build always
    // loads, and with the limits @molat/sync applies to peers, so every replica keeps the same attrs.
    const problem = findAttrsProblem(attrs);
    if (problem) return attrsError(where, problem, details);
  }
  for (const [name, value] of Object.entries(attrs ?? {})) {
    const spec = ownValue(specs, name);
    if (!spec) continue;
    if (spec.validate && !spec.validate(value as JsonValue)) {
      return violation(`${where} has an invalid value for "${name}": ${shown(value)}.`, `Pass a valid "${name}" (default: ${shown(spec.default ?? null)}).`, { ...details, attr: name, value });
    }
  }
  for (const [name, spec] of Object.entries(specs ?? {})) {
    if (spec.default === undefined && (ownValue(attrs, name) === undefined)) {
      return violation(`${where} is missing the required attr "${name}".`, `Set attrs.${name}.`, { ...details, attr: name });
    }
  }
  return null;
}

function checkMarks(schema: Schema, blockType: string, allowed: ReadonlySet<string> | null, marks: readonly Mark[] | undefined, details: Record<string, unknown>): MolatError | null {
  if (!marks) return null;
  /** The schema's types that came before: only when one is in conflict are the marks compared one by one. */
  const before = new Set<string>();
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i]!;
    const extraError = checkExtra(`Mark "${mark.type}"`, mark.extra, { ...details, mark: mark.type });
    if (extraError) return extraError;
    const spec = schema.marks.get(mark.type);
    if (!spec) {
      const error = checkAttrs(`Mark "${mark.type}"`, undefined, mark.attrs, { ...details, mark: mark.type });
      if (error) return error;
      continue;
    }
    if (allowed && !allowed.has(mark.type)) {
      return violation(`Mark "${mark.type}" is not allowed in a ${blockType}.`, allowed.size ? `Allowed marks: ${[...allowed].join(", ")}.` : `A ${blockType} takes no marks.`, { ...details, mark: mark.type });
    }
    const error = checkAttrs(`Mark "${mark.type}"`, spec.attrs, mark.attrs, { ...details, mark: mark.type });
    if (error) return error;
    const conflicts = schema.exclusions.get(mark.type);
    const isAlone = (spec.allowsOverlap || !before.has(mark.type)) && ![...(conflicts ?? [])].some((type) => before.has(type));
    before.add(mark.type);
    for (let j = 0; j < i && !isAlone; j++) {
      const other = marks[j]!;
      if (conflicts?.has(other.type)) return violation(`Marks "${other.type}" and "${mark.type}" cannot be on the same text.`, `Remove one of them.`, { ...details, marks: [other.type, mark.type] });
      if (other.type === mark.type && !spec.allowsOverlap) return violation(`Text has two "${mark.type}" marks.`, `Keep one; "${mark.type}" does not allow overlap.`, { ...details, mark: mark.type });
    }
  }
  return null;
}

const allowedSets = new WeakMap<object, ReadonlySet<string> | null>();
function allowedSet(list: readonly string[] | undefined): ReadonlySet<string> | null {
  if (!list) return null;
  let set = allowedSets.get(list);
  if (set === undefined) {
    set = new Set(list);
    allowedSets.set(list, set);
  }
  return set;
}

function checkContent(schema: Schema, block: Block, content: readonly Inline[]): MolatError | null {
  const spec = schema.blocks.get(block.type)!;
  const allowedMarks = allowedSet(spec.marks);
  const allowedAtoms = allowedSet(spec.atoms);
  let offset = 0;
  for (const inline of content) {
    const details = { blockId: block.id, offset };
    const shapeError = inlineShapeError(block, inline, details);
    if (shapeError) return shapeError;
    const extraError = checkExtra("An inline", inline.extra, details);
    if (extraError) return extraError;
    if (isTextRun(inline)) {
      if (inline.text.length === 0) return violation(`Block "${block.id}" has an empty text run.`, "Drop empty runs (content is normalized by operations).", details);
    } else {
      const atom = schema.atoms.get(inline.type);
      if (atom) {
        if (allowedAtoms && !allowedAtoms.has(inline.type)) return violation(`Atom "${inline.type}" is not allowed in a ${block.type}.`, allowedAtoms.size ? `Allowed atoms: ${[...allowedAtoms].join(", ")}.` : `A ${block.type} takes no atoms.`, { ...details, atom: inline.type });
        const error = checkAttrs(`Atom "${inline.type}"`, atom.attrs, inline.attrs, { ...details, atom: inline.type });
        if (error) return error;
      } else {
        const error = checkAttrs(`Atom "${inline.type}"`, undefined, inline.attrs, { ...details, atom: inline.type });
        if (error) return error;
      }
    }
    const error = checkMarks(schema, block.type, allowedMarks, inline.marks, details);
    if (error) return error;
    offset += isTextRun(inline) ? inline.text.length : 1;
  }
  return null;
}

/** Checks one block's own type, shape, attrs and content (not its children). */
export function checkBlock(schema: Schema, block: Block): MolatError | null {
  const details = { blockId: block.id };
  if (!isValidBlockId(block.id)) return violation(`Block id ${shown(block.id)} is not valid.`, 'Use a non-empty string that does not start with "$".', details);
  if (typeof block.type !== "string") return violation(`Block "${block.id}" has no type.`, "Set a block type.", details);
  const extraError = checkExtra(`Block "${block.id}"`, block.extra, details);
  if (extraError) return extraError;
  if (block.suggestion !== undefined && !isBlockSuggestion(block.suggestion) && !isUnknownBlockSuggestion(block.suggestion)) {
    return violation(`Block "${block.id}" has a suggestion that is not valid.`, 'Use { kind: "insert" | "split" | "join" | "remove" | "move" | "set", suggestion, author }, with from (a block id) for "split" and "move", moved (a block id) only for "remove", holdsKept (true) only for "insert", previous { blockType, attrs? } for "set" and optionally "move". Any other field must be plain JSON.', details);
  }
  const spec = schema.blocks.get(block.type);
  if (!spec) {
    // A type this schema doesn't know: kept as it is, with only its shape checked.
    if (block.content !== undefined && block.children !== undefined) return violation(`Block "${block.id}" has both content and children.`, "Text blocks have content; container blocks have children.", details);
    if (block.content !== undefined && !Array.isArray(block.content)) return violation(`Block "${block.id}" content is not a list.`, "Pass content as an array of inlines.", details);
    if (block.children !== undefined && !Array.isArray(block.children)) return violation(`Block "${block.id}" children is not a list.`, "Pass children as an array of blocks.", details);
    return checkAttrs(`Block "${block.id}" (${block.type})`, undefined, block.attrs, details) ?? (block.content ? checkOpaqueContent(block, block.content) : null);
  }
  const error = checkAttrs(`Block "${block.id}" (${block.type})`, spec.attrs, block.attrs, details);
  if (error) return error;
  if (spec.kind === "text") {
    if (!Array.isArray(block.content) || block.children) return violation(`A ${block.type} is a text block: it needs content and no children.`, "Set content (use [] when empty).", details);
    return checkContent(schema, block, block.content);
  }
  if (spec.kind === "container") {
    if (!Array.isArray(block.children) || block.content) return violation(`A ${block.type} is a container: it needs children and no content.`, "Put text in child blocks.", details);
    return null;
  }
  if (block.children || block.content) return violation(`A ${block.type} is an atom block: it has no content or children.`, "Remove content and children.", details);
  return null;
}

/** Checks that a parent (null = top level) allows each child type and is not empty. */
export function checkChildren(schema: Schema, parent: Block | null, children: readonly Block[]): MolatError | null {
  // A parent of a type this schema doesn't know holds whatever it holds.
  if (parent && !schema.blocks.has(parent.type)) return null;
  const allowed = parent ? allowedSet(schema.blocks.get(parent.type)?.children) : schema.topLevel;
  const where = parent ? `a ${parent.type}` : "the top level";
  const details = { parentId: parent ? parent.id : null };
  if (children.length === 0) {
    return parent
      ? violation(`The ${parent.type} "${parent.id}" has no children.`, `Remove it, or give it a child (e.g. a ${schema.defaultBlock}).`, details)
      : violation("The document has no blocks.", `Keep at least one block (e.g. an empty ${schema.defaultBlock}).`, details);
  }
  if (!allowed) return null;
  for (const child of children) {
    if (typeof child !== "object" || child === null) return violation("A block must be an object.", "Pass { id, type, content | children }.", details);
    if (!allowed.has(child.type) && schema.blocks.has(child.type)) {
      return violation(`A ${child.type} is not allowed in ${where}.`, `Allowed: ${[...allowed].join(", ")}.`, { ...details, blockId: child.id, type: child.type });
    }
  }
  return null;
}

function checkTree(schema: Schema, block: Block, seen: Set<BlockId> | null): MolatError | null {
  if (typeof block !== "object" || block === null) return violation("A block must be an object.", "Pass { id, type, content | children }.", {});
  if (seen) {
    if (seen.has(block.id)) return violation(`Block id "${block.id}" appears twice.`, "Give every block a unique id (createBlockId).", { blockId: block.id });
    seen.add(block.id);
  }
  const error = checkBlock(schema, block);
  if (error) return error;
  if (block.children) {
    const childError = checkChildren(schema, block, block.children);
    if (childError) return childError;
    for (const child of block.children) {
      const nested = checkTree(schema, child, seen);
      if (nested) return nested;
    }
  }
  return null;
}

/** Checks a whole document against the schema: types, shapes, attrs, marks, atoms, nesting and unique ids. */
export function validateDoc(doc: Doc, schema: Schema): Result {
  if (!doc || !Array.isArray(doc.blocks)) return fail("schema_violation", "A document is { blocks: Block[] }.", "Pass an object with a blocks array.");
  const problem = nestingProblem(doc);
  if (problem === "too_deep") return fail("too_deep", `The document nests deeper than ${MAX_NESTING} levels.`, "Flatten the document: fewer nested lists or quotes, simpler attrs.");
  if (problem === "hole") return fail("schema_violation", "The document has a list with a hole (a missing item).", "Pass lists with every item set, as JSON has.");
  return validateReadableDoc(doc, schema);
}

/**
 * validateDoc without the nesting check, for a document already known to pass it: createState
 * checks the document it was given once and validates the normalized copy, which nests no deeper.
 */
export function validateReadableDoc(doc: Doc, schema: Schema): Result {
  for (const block of doc.blocks) {
    if (block !== null && typeof block === "object" && treeHeight(block) > MAX_BLOCK_DEPTH) return fail("too_deep", `Blocks may nest at most ${MAX_BLOCK_DEPTH} levels deep.`, "Flatten the document: fewer nested lists or quotes.");
  }
  const seen = new Set<BlockId>();
  const top = checkChildren(schema, null, doc.blocks);
  if (top) return { ok: false, error: top };
  for (const block of doc.blocks) {
    const error = checkTree(schema, block, seen);
    if (error) return { ok: false, error };
  }
  return ok();
}

/** Checks only what a run of operations touched. */
export function checkTouched(schema: Schema, view: DocView, touched: Touched): MolatError | null {
  for (const id of touched.trees) {
    const block = blockOf(view, id);
    if (!block) continue;
    const error = checkTree(schema, block, null);
    if (error) return error;
  }
  for (const id of touched.blocks) {
    const block = blockOf(view, id);
    if (!block) continue;
    const error = checkBlock(schema, block);
    if (error) return error;
  }
  for (const parentId of touched.parents) {
    const parent = parentId === null ? null : blockOf(view, parentId);
    if (parent === undefined) continue;
    // It lost a child, then went, and came back under the same id as a block that holds none.
    if (parent !== null && parent.children === undefined) continue;
    const error = checkChildren(schema, parent, parent ? parent.children ?? [] : siblingsOf(view, null));
    if (error) return error;
  }
  return null;
}
