import type { Touched } from "./apply-operation.ts";
import { isValidBlockId } from "./apply-operation.ts";
import type { Schema } from "./create-schema.ts";
import { blockOf, MAX_BLOCK_DEPTH, siblingsOf, treeHeight } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import { isTextRun } from "./model.ts";
import type { Attrs, Block, BlockId, Doc, Inline, JsonValue, Mark } from "./model.ts";
import type { MolatError, Result } from "./operation.ts";
import { findAttrsProblem, isPlainObject, isTooDeep, MAX_ATTR_NESTING, MAX_ATTR_VALUES, MAX_NESTING, ownValue } from "./json.ts";
import type { AttrsProblem } from "./json.ts";
import { fail, ok } from "./result.ts";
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

function attrsError(where: string, problem: AttrsProblem, details: Record<string, unknown>): MolatError {
  const name = problem.attr;
  const at = { ...details, attr: name };
  if (problem.reason === "too_deep") return { code: "too_deep", message: `${where} has attr "${name}" nested deeper than ${MAX_ATTR_NESTING} levels.`, fix: "Use a flatter attr value.", details: at };
  if (problem.reason === "too_large") return { code: "too_large", message: `${where} has attrs holding more than ${MAX_ATTR_VALUES} values in all (found in "${name}").`, fix: "Use smaller attr values.", details: at };
  return violation(`${where} has attr "${name}" that is not plain JSON (a non-finite number, undefined, or a class instance).`, "Use only strings, finite numbers, booleans, null, plain objects and arrays.", at);
}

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
    if (!spec) {
      const known = Object.keys(specs ?? {});
      return violation(`${where} has unknown attr "${name}".`, known.length ? `Use only: ${known.join(", ")}.` : "Remove the attrs.", { ...details, attr: name });
    }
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
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i]!;
    const spec = schema.marks.get(mark.type);
    if (!spec) return violation(`Unknown mark "${mark.type}".`, `Use a mark from the schema: ${[...schema.marks.keys()].join(", ")}.`, { ...details, mark: mark.type });
    if (allowed && !allowed.has(mark.type)) {
      return violation(`Mark "${mark.type}" is not allowed in a ${blockType}.`, allowed.size ? `Allowed marks: ${[...allowed].join(", ")}.` : `A ${blockType} takes no marks.`, { ...details, mark: mark.type });
    }
    const error = checkAttrs(`Mark "${mark.type}"`, spec.attrs, mark.attrs, { ...details, mark: mark.type });
    if (error) return error;
    const conflicts = schema.exclusions.get(mark.type);
    for (let j = 0; j < i; j++) {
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
    if (isTextRun(inline)) {
      if (inline.text.length === 0) return violation(`Block "${block.id}" has an empty text run.`, "Drop empty runs (content is normalized by operations).", details);
    } else {
      const atom = schema.atoms.get(inline.type);
      if (!atom) return violation(`Unknown inline atom "${inline.type}".`, `Use an atom from the schema: ${[...schema.atoms.keys()].join(", ")}.`, { ...details, atom: inline.type });
      if (allowedAtoms && !allowedAtoms.has(inline.type)) return violation(`Atom "${inline.type}" is not allowed in a ${block.type}.`, allowedAtoms.size ? `Allowed atoms: ${[...allowedAtoms].join(", ")}.` : `A ${block.type} takes no atoms.`, { ...details, atom: inline.type });
      const error = checkAttrs(`Atom "${inline.type}"`, atom.attrs, inline.attrs, { ...details, atom: inline.type });
      if (error) return error;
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
  const spec = schema.blocks.get(block.type);
  if (!spec) return violation(`Unknown block type "${block.type}".`, `Use a block type from the schema: ${[...schema.blocks.keys()].join(", ")}.`, { ...details, type: block.type });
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
    if (!allowed.has(child.type)) {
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
  if (isTooDeep(doc)) return fail("too_deep", `The document nests deeper than ${MAX_NESTING} levels.`, "Flatten the document: fewer nested lists or quotes, simpler attrs.");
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
    const error = checkChildren(schema, parent, parent ? parent.children ?? [] : siblingsOf(view, null));
    if (error) return error;
  }
  return null;
}
