import type { AttrSpec, Doc, MolatError, Result, SchemaSpec } from "@molat/engine";
import { stableJson } from "./inline.ts";
import { urlAttrs } from "./url.ts";
import { maxDepth } from "./draft.ts";
import { own } from "./own.ts";

/** One way a document breaks its schema. `path` points at the value, e.g. `blocks[2].children[0].attrs.level`. */
export interface SchemaProblem {
  readonly path: string;
  readonly code: string;
  readonly message: string;
  readonly blockId?: string;
}

/**
 * Checks that `doc` is a well-formed document for `schema`: block, mark and atom types exist and are
 * allowed where they are, block kinds match, attrs are declared, valid and present when required,
 * ids are unique. On failure the error lists every problem in `details.problems`.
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
  const seenIds = new Set<string>();

  const checkAttrs = (value: unknown, specs: Readonly<Record<string, AttrSpec>> | undefined, path: string, what: string, blockId?: string): void => {
    if (value !== undefined && !isObject(value)) {
      report(path, "invalid_attrs", `${what} attrs must be an object.`, blockId);
      return;
    }
    const attrs = (value ?? {}) as Record<string, unknown>;
    for (const [key, attr] of Object.entries(attrs)) {
      const isSafe = own(urlAttrs, key);
      if (isSafe && typeof attr === "string" && !isSafe(attr)) {
        report(`${path}.${key}`, "unsafe_url", `${what} has a URL whose scheme is not allowed (links: http, https, mailto, tel or relative; images also blob: and base64 raster data:).`, blockId);
      }
      const spec = own(specs, key);
      if (!spec) report(`${path}.${key}`, "unknown_attr", `${what} has no attr "${key}".`, blockId);
      else if (!isJson(attr)) report(`${path}.${key}`, "invalid_attr", `Attr "${key}" is not a JSON value, or nests more than ${maxDepth} levels.`, blockId);
      else if (spec.validate && !spec.validate(attr as never)) report(`${path}.${key}`, "invalid_attr", `Attr "${key}" of ${what} rejects ${JSON.stringify(attr)}.`, blockId);
    }
    for (const [key, spec] of Object.entries(specs ?? {})) {
      if (!("default" in spec) && attrs[key] === undefined) report(`${path}.${key}`, "missing_attr", `${what} needs attr "${key}".`, blockId);
    }
  };

  const checkBlock = (block: unknown, path: string, allowed: readonly string[], parent: string, depth = 1): void => {
    if (depth > maxDepth) {
      report(path, "too_deep", `Blocks nest more than ${maxDepth} levels deep here; nothing below is checked.`);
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
    const spec = typeof type === "string" ? own(schema.blocks, type) : undefined;
    if (typeof type !== "string" || !spec) {
      report(`${path}.type`, "unknown_block", `Block type ${JSON.stringify(type)} is not in the schema.`, id);
      return;
    }
    if (!allowed.includes(type)) report(`${path}.type`, "block_not_allowed", `${parent} cannot hold a "${type}" block; allowed: ${allowed.join(", ") || "none"}.`, id);
    checkAttrs(block.attrs, spec.attrs, `${path}.attrs`, `Block "${type}"`, id);
    const hasContent = block.content !== undefined;
    const hasChildren = block.children !== undefined;
    if (spec.kind === "text") {
      if (hasChildren) report(`${path}.children`, "unexpected_children", `"${type}" is a text block: it has content, not children.`, id);
      if (!Array.isArray(block.content)) report(`${path}.content`, "missing_content", `"${type}" is a text block and needs a content array.`, id);
      else block.content.forEach((inline, i) => checkInline(inline, `${path}.content[${i}]`, type, id));
    } else if (spec.kind === "container") {
      if (hasContent) report(`${path}.content`, "unexpected_content", `"${type}" is a container: it has children, not content.`, id);
      if (!Array.isArray(block.children)) report(`${path}.children`, "missing_children", `"${type}" is a container and needs a children array.`, id);
      else block.children.forEach((child, i) => checkBlock(child, `${path}.children[${i}]`, spec.children ?? [], `"${type}"`, depth + 1));
    } else if (hasContent || hasChildren) {
      report(path, "unexpected_content", `"${type}" is an atom block: it has neither content nor children.`, id);
    }
  };

  const checkInline = (inline: unknown, path: string, blockType: string, blockId: string | undefined): void => {
    const spec = own(schema.blocks, blockType)!;
    if (!isObject(inline)) {
      report(path, "not_an_inline", "An inline is a text run `{ text }` or an atom `{ type }`.", blockId);
      return;
    }
    if (typeof inline.text === "string") {
      if (inline.text === "") report(`${path}.text`, "empty_text", "Text runs are never empty; drop the run.", blockId);
    } else if (typeof inline.type === "string") {
      const atom = own(schema.atoms, inline.type);
      if (!atom) report(`${path}.type`, "unknown_atom", `Atom type "${inline.type}" is not in the schema.`, blockId);
      else {
        if (spec.atoms && !spec.atoms.includes(inline.type)) report(`${path}.type`, "atom_not_allowed", `"${blockType}" does not allow "${inline.type}" atoms.`, blockId);
        checkAttrs(inline.attrs, atom.attrs, `${path}.attrs`, `Atom "${inline.type}"`, blockId);
      }
    } else {
      report(path, "not_an_inline", "An inline is a text run `{ text }` or an atom `{ type }`.", blockId);
    }
    if (inline.marks === undefined) return;
    if (!Array.isArray(inline.marks)) {
      report(`${path}.marks`, "invalid_marks", "Marks must be an array.", blockId);
      return;
    }
    const kept: { type: string; key: string }[] = [];
    inline.marks.forEach((m, i) => {
      const markPath = `${path}.marks[${i}]`;
      if (!isObject(m) || typeof m.type !== "string") {
        report(markPath, "not_a_mark", "A mark is an object with a `type`.", blockId);
        return;
      }
      const markSpec = own(schema.marks, m.type);
      if (!markSpec) {
        report(`${markPath}.type`, "unknown_mark", `Mark type "${m.type}" is not in the schema.`, blockId);
        return;
      }
      if (spec.marks && !spec.marks.includes(m.type)) report(`${markPath}.type`, "mark_not_allowed", `"${blockType}" does not allow "${m.type}" marks.`, blockId);
      checkAttrs(m.attrs, markSpec.attrs, `${markPath}.attrs`, `Mark "${m.type}"`, blockId);
      const key = `${m.type as string} ${isJson(m.attrs ?? {}) ? stableJson(m.attrs ?? {}) : "?"}`;
      if (kept.some((k) => k.key === key)) report(markPath, "duplicate_mark", `The same "${m.type}" mark is on this run twice.`, blockId);
      else if (!markSpec.allowsOverlap && kept.some((k) => k.type === m.type)) report(markPath, "overlapping_mark", `Only one "${m.type}" mark can be on a run.`, blockId);
      const markType = m.type;
      const clash = kept.find((k) => markSpec.excludes?.includes(k.type) || own(schema.marks, k.type)?.excludes?.includes(markType));
      if (clash && clash.type !== m.type) report(markPath, "excluded_mark", `"${m.type}" and "${clash.type}" cannot be on the same text.`, blockId);
      kept.push({ type: m.type, key });
    });
  };

  doc.blocks.forEach((block, i) => checkBlock(block, `blocks[${i}]`, schema.topLevel, "The document"));
  return problems.length ? failure(problems) : { ok: true, value: doc as unknown as Doc };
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

/** Whether `value` is plain JSON nested at most maxDepth levels, checked without recursion. */
function isJson(value: unknown): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  const seen = new Set<object>();
  while (stack.length) {
    const { value: item, depth } = stack.pop()!;
    if (item === null || typeof item === "string" || typeof item === "boolean") continue;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) return false;
      continue;
    }
    if (depth >= maxDepth || !(Array.isArray(item) || isObject(item)) || seen.has(item)) return false;
    seen.add(item);
    for (const child of Array.isArray(item) ? item : Object.values(item)) stack.push({ value: child, depth: depth + 1 });
  }
  return true;
}
