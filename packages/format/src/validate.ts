import { findAttrsProblem, MAX_ATTR_NESTING, MAX_ATTR_VALUES, MAX_BLOCK_DEPTH, MAX_NESTING } from "@molat/engine";
import type { AttrSpec, BlockSpec, Doc, MolatError, Result, SchemaSpec } from "@molat/engine";
import { stableJson } from "./inline.ts";
import { urlAttrs } from "./url.ts";
import { own } from "./own.ts";

/** One way a document breaks its schema. `path` points at the value, e.g. `blocks[2].children[0].attrs.level`. */
export interface SchemaProblem {
  readonly path: string;
  readonly code: string;
  readonly message: string;
  readonly blockId?: string;
}

const limitsText = `JSON values nested at most ${MAX_ATTR_NESTING} levels, ${MAX_ATTR_VALUES} values in all`;
const problemText = { too_deep: "nested too deep", too_large: "past the size limit", not_json: "not plain JSON" } as const;

/**
 * Checks that `doc` is a well-formed document for `schema`, by the rules the engine loads a document
 * with: known block, mark and atom types are allowed where they are, block kinds match, known attrs
 * are valid and present when required, attrs and `extra` are JSON within the engine's limits, ids are
 * unique, nothing nests deeper than the engine allows, and neither the document nor a known
 * container is empty. Names the schema doesn't know (block, mark and atom types, attrs) are not
 * problems: such content is kept as it is, as the engine keeps it, and inside a block of unknown type
 * only the shape is checked. So ok means the engine loads the document. A few things are problems
 * here although the engine loads them (see SPEC §5). On failure the error lists every problem in
 * `details.problems`. Linear in the size of the document.
 */
export function validateDoc(doc: unknown, schema: SchemaSpec): Result<Doc> {
  const problems: SchemaProblem[] = [];
  const report = (path: string, code: string, message: string, blockId?: string): void => {
    problems.push(blockId === undefined ? { path, code, message } : { path, code, message, blockId });
  };
  if (!isObject(doc) || !Array.isArray(doc.blocks)) {
    report("", "not_a_doc", "A document is an object with a `blocks` array.");
    return failure(problems);
  }
  // The engine first checks how deep the whole value nests, fields it doesn't define included.
  if (nestsDeeperThan(doc, MAX_NESTING)) {
    report("", "too_deep", `The document nests deeper than ${MAX_NESTING} levels (objects and arrays, unknown fields included), more than the engine allows; nothing is checked.`);
    return failure(problems);
  }
  const seenIds = new Set<string>();
  const exclusions = exclusionsOf(schema);

  /** Reports what the engine refuses in one node's attrs; true when they are JSON within the engine's limits. */
  const checkAttrs = (value: unknown, specs: Readonly<Record<string, AttrSpec>> | undefined, path: string, what: string, blockId?: string): boolean => {
    if (value !== undefined && !isPlainRecord(value)) {
      report(path, "invalid_attrs", `${what} attrs must be a plain object.`, blockId);
      return false;
    }
    const attrs = (value ?? {}) as Record<string, unknown>;
    // The engine's own check, so ok here means the engine loads the document: plain JSON, nested and
    // sized within its limits, an attr whose value is undefined being absent. Bounded work on any value.
    const problem = findAttrsProblem(attrs);
    if (problem) report(`${path}.${problem.attr}`, "invalid_attr", `${what} attrs must hold ${limitsText} (attr "${problem.attr}" is ${problemText[problem.reason]}).`, blockId);
    for (const [key, attr] of Object.entries(attrs)) {
      const isSafe = own(urlAttrs, key);
      if (isSafe && typeof attr === "string" && !isSafe(attr)) {
        report(`${path}.${key}`, "unsafe_url", `${what} has a URL whose scheme is not allowed (links: http, https, mailto, tel or relative; images also blob: and base64 raster data:).`, blockId);
      }
      // As in the engine, a known attr's validator sees only values within the limits, undefined included.
      const spec = own(specs, key);
      if (!problem && spec?.validate && !spec.validate(attr as never)) report(`${path}.${key}`, "invalid_attr", `Attr "${key}" of ${what} rejects ${String(JSON.stringify(attr))}.`, blockId);
    }
    // As in the engine: an attr without a default is required, and only an own property counts.
    for (const [key, spec] of Object.entries(specs ?? {})) {
      if (spec.default === undefined && own(attrs, key) === undefined) report(`${path}.${key}`, "missing_attr", `${what} needs attr "${key}".`, blockId);
    }
    return problem === null;
  };

  /** Reports `extra` the engine refuses; true when it is absent or an object within the engine's limits. */
  const checkExtra = (value: unknown, path: string, what: string, blockId?: string): boolean => {
    if (value === undefined || (isPlainRecord(value) && findAttrsProblem(value) === null)) return true;
    report(path, "invalid_extra", `${what} extra must be an object of ${limitsText}.`, blockId);
    return false;
  };

  /** `allowed` is null inside a block of unknown type, which holds whatever it holds. */
  const checkBlock = (block: unknown, path: string, allowed: readonly string[] | null, parent: string, depth = 1): void => {
    if (depth > MAX_BLOCK_DEPTH) {
      report(path, "too_deep", `Blocks nest more than ${MAX_BLOCK_DEPTH} levels deep here, more than the engine allows; nothing below is checked.`);
      return;
    }
    if (!isObject(block)) {
      report(path, "not_a_block", "A block is an object with `id` and `type`.");
      return;
    }
    const id = typeof block.id === "string" && block.id !== "" ? block.id : undefined;
    if (id === undefined) report(`${path}.id`, "missing_id", "Every block needs a non-empty string id.");
    else if (id.startsWith("$")) report(`${path}.id`, "invalid_id", `Block ids never start with "$" (reserved).`, id);
    else if (seenIds.has(id)) report(`${path}.id`, "duplicate_id", `Id "${id}" is used by another block.`, id);
    else seenIds.add(id);
    const type = block.type;
    if (typeof type !== "string") {
      report(`${path}.type`, "missing_type", "Every block needs a string type.", id);
      return;
    }
    checkExtra(block.extra, `${path}.extra`, `Block "${type}"`, id);
    const spec = own(schema.blocks, type);
    if (!spec) {
      // A type the schema doesn't know: only its shape is checked, as in the engine.
      checkAttrs(block.attrs, undefined, `${path}.attrs`, `Block "${type}"`, id);
      if (block.content !== undefined && block.children !== undefined) report(path, "unexpected_children", `"${type}" has both content and children.`, id);
      if (block.content !== undefined && !Array.isArray(block.content)) report(`${path}.content`, "missing_content", `The content of "${type}" must be an array.`, id);
      if (block.children !== undefined && !Array.isArray(block.children)) report(`${path}.children`, "missing_children", `The children of "${type}" must be an array.`, id);
      if (Array.isArray(block.content)) block.content.forEach((inline, i) => checkOpaqueInline(inline, `${path}.content[${i}]`, id));
      if (Array.isArray(block.children)) block.children.forEach((child, i) => checkBlock(child, `${path}.children[${i}]`, null, `"${type}"`, depth + 1));
      return;
    }
    if (allowed !== null && !allowed.includes(type)) report(`${path}.type`, "block_not_allowed", `${parent} cannot hold a "${type}" block; allowed: ${allowed.join(", ") || "none"}.`, id);
    checkAttrs(block.attrs, spec.attrs, `${path}.attrs`, `Block "${type}"`, id);
    // Truthy, as the engine checks them: `children: null` on a text block is no children.
    const { content, children } = block;
    if (spec.kind === "text") {
      if (children) report(`${path}.children`, "unexpected_children", `"${type}" is a text block: it has content, not children.`, id);
      if (!Array.isArray(content)) report(`${path}.content`, "missing_content", `"${type}" is a text block and needs a content array.`, id);
      else content.forEach((inline, i) => checkInline(inline, `${path}.content[${i}]`, spec, type, id));
    } else if (spec.kind === "container") {
      if (content) report(`${path}.content`, "unexpected_content", `"${type}" is a container: it has children, not content.`, id);
      if (!Array.isArray(children)) report(`${path}.children`, "missing_children", `"${type}" is a container and needs a children array.`, id);
      else if (children.length === 0) report(`${path}.children`, "empty_container", `"${type}" is a container and needs at least one child.`, id);
      else children.forEach((child, i) => checkBlock(child, `${path}.children[${i}]`, spec.children ?? [], `"${type}"`, depth + 1));
    } else if (content || children) {
      report(path, "unexpected_content", `"${type}" is an atom block: it has neither content nor children.`, id);
    }
  };

  /** One inline of a known text block. Linear in its marks: each mark is checked against sets of what came before. */
  const checkInline = (inline: unknown, path: string, spec: BlockSpec, blockType: string, blockId: string | undefined): void => {
    if (!isPlainRecord(inline)) {
      report(path, "not_an_inline", "An inline is a text run `{ text }` or an atom `{ type }`.", blockId);
      return;
    }
    checkExtra(inline.extra, `${path}.extra`, "An inline", blockId);
    if (typeof inline.text === "string") {
      if (inline.text === "") report(`${path}.text`, "empty_text", "Text runs are never empty; drop the run.", blockId);
    } else if (typeof inline.type === "string") {
      const atom = own(schema.atoms, inline.type);
      if (atom && spec.atoms && !spec.atoms.includes(inline.type)) report(`${path}.type`, "atom_not_allowed", `"${blockType}" does not allow "${inline.type}" atoms.`, blockId);
      checkAttrs(inline.attrs, atom?.attrs, `${path}.attrs`, `Atom "${inline.type}"`, blockId);
    } else {
      report(path, "not_an_inline", "An inline is a text run `{ text }` or an atom `{ type }`.", blockId);
    }
    if (inline.marks === undefined) return;
    if (!Array.isArray(inline.marks)) {
      report(`${path}.marks`, "invalid_marks", "Marks must be an array.", blockId);
      return;
    }
    const keys = new Set<string>();
    // Each known type seen so far on this run, with the first mark of it.
    const seenTypes = new Map<string, number>();
    inline.marks.forEach((m: unknown, i) => {
      const markPath = `${path}.marks[${i}]`;
      if (!isPlainRecord(m) || typeof m.type !== "string") {
        report(markPath, "not_a_mark", "A mark is an object with a `type`.", blockId);
        return;
      }
      const markType = m.type;
      const markSpec = own(schema.marks, markType);
      const isExtraClean = checkExtra(m.extra, `${markPath}.extra`, `Mark "${markType}"`, blockId);
      if (markSpec && spec.marks && !spec.marks.includes(markType)) report(`${markPath}.type`, "mark_not_allowed", `"${blockType}" does not allow "${markType}" marks.`, blockId);
      const isClean = checkAttrs(m.attrs, markSpec?.attrs, `${markPath}.attrs`, `Mark "${markType}"`, blockId) && isExtraClean;
      // Keyed only when attrs and extra are within the limits, so the key costs at most their size.
      const key = isClean ? `${markType} ${stableJson(m.attrs ?? {})} ${stableJson(m.extra ?? {})}` : undefined;
      if (key !== undefined && keys.has(key)) report(markPath, "duplicate_mark", `The same "${markType}" mark is on this run twice.`, blockId);
      else if (markSpec && !markSpec.allowsOverlap && seenTypes.has(markType)) report(markPath, "overlapping_mark", `Only one "${markType}" mark can be on a run.`, blockId);
      if (key !== undefined) keys.add(key);
      if (!markSpec) return;
      // The schema bounds each type's exclusions, so this is constant work per mark.
      for (const other of exclusions.get(markType) ?? []) {
        if (seenTypes.has(other)) {
          report(markPath, "excluded_mark", `"${markType}" and "${other}" cannot be on the same text.`, blockId);
          break;
        }
      }
      if (!seenTypes.has(markType)) seenTypes.set(markType, i);
    });
  };

  /** One inline of a block of unknown type: only its shape, as the engine checks it there. */
  const checkOpaqueInline = (inline: unknown, path: string, blockId: string | undefined): void => {
    if (!isPlainRecord(inline) || (typeof inline.text !== "string" && typeof inline.type !== "string")) {
      report(path, "not_an_inline", "An inline is a text run `{ text }` or an atom `{ type }`.", blockId);
      return;
    }
    checkExtra(inline.extra, `${path}.extra`, "An inline", blockId);
    if (typeof inline.text !== "string") checkAttrs(inline.attrs, undefined, `${path}.attrs`, `Atom "${String(inline.type)}"`, blockId);
    if (inline.marks === undefined) return;
    if (!Array.isArray(inline.marks)) {
      report(`${path}.marks`, "invalid_marks", "Marks must be an array.", blockId);
      return;
    }
    inline.marks.forEach((m: unknown, i) => {
      const markPath = `${path}.marks[${i}]`;
      if (!isPlainRecord(m) || typeof m.type !== "string") {
        report(markPath, "not_a_mark", "A mark is an object with a `type`.", blockId);
        return;
      }
      checkExtra(m.extra, `${markPath}.extra`, `Mark "${m.type}"`, blockId);
      checkAttrs(m.attrs, undefined, `${markPath}.attrs`, `Mark "${m.type}"`, blockId);
    });
  };

  if (doc.blocks.length === 0) report("blocks", "empty_doc", "A document needs at least one block, e.g. an empty paragraph.");
  doc.blocks.forEach((block, i) => checkBlock(block, `blocks[${i}]`, schema.topLevel, "The document"));
  return problems.length ? failure(problems) : { ok: true, value: doc as unknown as Doc };
}

/** For each mark type, the types it can't share text with, in both directions of `excludes`, as the engine builds them. */
function exclusionsOf(schema: SchemaSpec): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (a: string, b: string): void => {
    let set = out.get(a);
    if (!set) out.set(a, (set = new Set()));
    set.add(b);
  };
  for (const [type, mark] of Object.entries(schema.marks)) {
    for (const other of mark.excludes ?? []) {
      add(type, other);
      add(other, type);
    }
  }
  return out;
}

/**
 * Whether objects and arrays in `value` nest deeper than `limit`, counted as the engine counts
 * them. Iterative; an object reached again is walked again only when reached deeper, so the work
 * stays bounded for in-process callers that share objects.
 */
function nestsDeeperThan(value: unknown, limit: number): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  const deepest = new Map<object, number>();
  while (stack.length > 0) {
    const [item, depth] = stack.pop()!;
    if (item === null || typeof item !== "object" || (deepest.get(item) ?? 0) >= depth) continue;
    if (depth > limit) return true;
    deepest.set(item, depth);
    for (const child of Array.isArray(item) ? item : Object.values(item)) {
      if (child !== null && typeof child === "object") stack.push([child, depth + 1]);
    }
  }
  return false;
}

function failure(problems: readonly SchemaProblem[]): Result<Doc> {
  const first = problems[0]!;
  const error: MolatError = {
    code: "schema_violation",
    message: `${problems.length} schema problem${problems.length === 1 ? "" : "s"}; first at ${first.path || "the root"}: ${first.message}`,
    fix: "Fix each entry in details.problems (path, code, message) and validate again.",
    details: { problems },
  };
  return { ok: false, error };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A plain object, as the engine requires for attrs, extra, inlines and marks: no class instances. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

