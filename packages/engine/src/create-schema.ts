import { errorOf } from "./result.ts";
import type { AtomSpec, BlockSpec, MarkSpec, SchemaSpec } from "./schema.ts";

/** A checked SchemaSpec with fast lookups. Create it with `createSchema`. */
export interface Schema {
  readonly spec: SchemaSpec;
  readonly blocks: ReadonlyMap<string, BlockSpec>;
  readonly marks: ReadonlyMap<string, MarkSpec>;
  readonly atoms: ReadonlyMap<string, AtomSpec>;
  readonly topLevel: ReadonlySet<string>;
  readonly defaultBlock: string;
  /** For each mark type, the mark types that cannot share text with it (both directions of `excludes`). */
  readonly exclusions: ReadonlyMap<string, ReadonlySet<string>>;
  /** For each list block type, its item type. */
  readonly listItems: ReadonlyMap<string, string>;
}

function invalid(message: string, fix: string): never {
  throw errorOf({ code: "invalid_schema", message, fix });
}

/** Checks a SchemaSpec and indexes it. Throws an error with code "invalid_schema" and a fix when the spec is inconsistent. */
export function createSchema(spec: SchemaSpec): Schema {
  const blocks = new Map(Object.entries(spec.blocks));
  const marks = new Map(Object.entries(spec.marks));
  const atoms = new Map(Object.entries(spec.atoms));

  for (const [type, block] of blocks) {
    if (block.kind !== "text" && block.kind !== "container" && block.kind !== "atom") {
      invalid(`Block type "${type}" has kind "${String(block.kind)}".`, `Use "text", "container" or "atom".`);
    }
    if (atoms.has(type)) invalid(`"${type}" is both a block type and an inline atom type.`, "Give them different names.");
    if (block.kind === "container") {
      if (!block.children || block.children.length === 0) {
        invalid(`Container block "${type}" allows no children.`, `List the allowed child types in blocks.${type}.children.`);
      }
      for (const child of block.children) {
        if (!blocks.has(child)) invalid(`Block "${type}" allows unknown child type "${child}".`, `Define blocks.${child} or remove it.`);
      }
    }
    if (block.list) {
      const item = block.children?.[0];
      if (block.kind !== "container" || item === undefined || blocks.get(item)?.kind !== "container") {
        invalid(`List block "${type}" must be a container whose first child type is a container (the item).`, `Fix blocks.${type}.children.`);
      }
    }
    if (block.code && block.kind !== "text") invalid(`Only text blocks can be code; "${type}" is ${block.kind}.`, `Remove blocks.${type}.code.`);
    for (const mark of block.marks ?? []) {
      if (!marks.has(mark)) invalid(`Block "${type}" allows unknown mark "${mark}".`, `Define marks.${mark} or remove it.`);
    }
    for (const atom of block.atoms ?? []) {
      if (!atoms.has(atom)) invalid(`Block "${type}" allows unknown atom "${atom}".`, `Define atoms.${atom} or remove it.`);
    }
    if (block.next !== undefined && blocks.get(block.next)?.kind !== "text") {
      invalid(`Block "${type}" has next "${block.next}", which is not a text block.`, `Point blocks.${type}.next at a text block type.`);
    }
  }

  const exclusions = new Map<string, Set<string>>();
  for (const type of marks.keys()) exclusions.set(type, new Set());
  for (const [type, mark] of marks) {
    for (const other of mark.excludes ?? []) {
      if (!marks.has(other)) invalid(`Mark "${type}" excludes unknown mark "${other}".`, `Define marks.${other} or remove it.`);
      if (other === type) invalid(`Mark "${type}" excludes itself.`, "Use allowsOverlap: false to keep one mark of a type per text.");
      exclusions.get(type)!.add(other);
      exclusions.get(other)!.add(type);
    }
  }

  if (spec.topLevel.length === 0) invalid("topLevel is empty.", "List the block types allowed at the top level.");
  for (const type of spec.topLevel) {
    if (!blocks.has(type)) invalid(`topLevel lists unknown block type "${type}".`, `Define blocks.${type} or remove it.`);
  }
  const defaultSpec = blocks.get(spec.defaultBlock);
  if (!defaultSpec || defaultSpec.kind !== "text") {
    invalid(`defaultBlock "${spec.defaultBlock}" is not a text block type.`, "Set defaultBlock to a text block type, e.g. paragraph.");
  }
  if (!spec.topLevel.includes(spec.defaultBlock)) {
    invalid(`defaultBlock "${spec.defaultBlock}" is not allowed at the top level.`, "Add it to topLevel.");
  }

  const listItems = new Map<string, string>();
  for (const [type, block] of blocks) if (block.list) listItems.set(type, block.children![0]!);

  return {
    spec,
    blocks,
    marks,
    atoms,
    topLevel: new Set(spec.topLevel),
    defaultBlock: spec.defaultBlock,
    exclusions,
    listItems,
  };
}
