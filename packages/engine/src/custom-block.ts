// Custom blocks: an app's own block type, defined once and understood by every Molat package.
// The definition is plain data plus functions, with no DOM: the view mounts `element`, writers
// call the serializers, and the editor exposes `commands` to people and agents alike.

import { defaultSchemaSpec } from "./default-schema.ts";
import type { Attrs, Block, BlockId, Doc, Inline, JsonValue, Selection } from "./model.ts";
import type { Operation, Result } from "./operation.ts";
import type { AttrSpec, BlockSpec, SchemaSpec } from "./schema.ts";
import type { Schema } from "./create-schema.ts";
import { errorOf } from "./result.ts";

/** What a block command sees: the document as it is now, and a way to make ids for new blocks. */
export interface BlockCommandContext {
  readonly doc: Doc;
  readonly selection: Selection;
  readonly schema: Schema;
  /** A block id no block in the document has. */
  createBlockId(): BlockId;
}

/** The change a block command asks for. The editor applies it as one transaction, so it is undone as one step. */
export interface BlockEdit {
  readonly ops: readonly Operation[];
  readonly selectionAfter?: Selection;
}

/**
 * A command that comes with a block, e.g. "insertEmbed" with `{ url }`. Args come from people and
 * agents alike: check them. Return a failed Result (with a fix) when the command doesn't apply.
 */
export type BlockCommand = (context: BlockCommandContext, args: Readonly<Record<string, unknown>>) => Result<BlockEdit>;

/** What an app passes to `defineBlock`. */
export interface BlockDefinitionInput {
  /** The block type stored in documents, e.g. "embed". Lower case, digits and "_"; must not be a built-in type. */
  readonly type: string;
  /** How the block sits in the schema. Every attr needs a `validate`: attrs arrive from documents, peers and agents. */
  readonly spec: BlockSpec;
  /** Custom element name the view mounts for the block, e.g. "my-chart". It gets the block's attrs as its `attrs` property. */
  readonly element?: string;
  /** The block as one or more lines of Markdown. */
  readonly toMarkdown?: (block: Block) => string;
  /** Attrs for a line of Markdown standing alone (a paragraph of its own), or null when the line isn't this block. */
  readonly fromMarkdown?: (line: string) => Attrs | null;
  /** The block as HTML. Escape everything taken from attrs. */
  readonly toHTML?: (block: Block) => string;
  /** The block as text, for formats that can't hold it (DOCX, plain text) and for undoing a paste back to text. */
  readonly toInlines?: (block: Block) => readonly Inline[];
  /** Commands that create or change this block, run with `editor.run(name, args)`. */
  readonly commands?: Readonly<Record<string, BlockCommand>>;
}

/** A checked block definition. Make one with `defineBlock`. */
export interface BlockDefinition extends Omit<BlockDefinitionInput, "commands"> {
  readonly commands: ReadonlyMap<string, BlockCommand>;
}

/** Event a custom block's element dispatches to change its attrs: `detail.attrs` holds the attrs that change. */
export const ATTRS_CHANGE_EVENT = "molat-attrs-change";

const TYPE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
// Custom element names, limited to ASCII: a lower-case letter, then a hyphen somewhere.
const ELEMENT_NAME = /^[a-z][a-z0-9._]*-[a-z0-9._-]*$/;
// Names the HTML spec reserves; customElements.define refuses them.
const RESERVED_ELEMENTS = new Set(["annotation-xml", "color-profile", "font-face", "font-face-src", "font-face-uri", "font-face-format", "font-face-name", "missing-glyph"]);
const COMMAND_NAME = /^[a-zA-Z][a-zA-Z0-9]{0,63}$/;

function invalid(message: string, fix: string): never {
  throw errorOf({ code: "invalid_block_definition", message, fix });
}

/** Whether `name` can be a custom element name (ASCII form). */
export function isCustomElementName(name: string): boolean {
  return name.length <= 100 && ELEMENT_NAME.test(name) && !RESERVED_ELEMENTS.has(name);
}

/** A validator that treats a throw as "invalid", so a buggy check can't break loading a document. */
function safeValidator(check: (value: JsonValue) => boolean): (value: JsonValue) => boolean {
  return (value) => {
    try {
      return check(value) === true;
    } catch {
      return false;
    }
  };
}

/**
 * Checks a custom block definition and returns it frozen. Throws an error with code
 * "invalid_block_definition" and a fix when something is wrong. Pass the result to
 * `createEditor({ blocks })`, the view, and the writers.
 */
export function defineBlock(input: BlockDefinitionInput): BlockDefinition {
  if (typeof input !== "object" || input === null) invalid("A block definition is an object.", "Pass { type, spec, ... }.");
  const { type, spec } = input;
  if (typeof type !== "string" || !TYPE_NAME.test(type)) {
    invalid(`Block type ${JSON.stringify(type)} is not a valid name.`, 'Use lower case letters, digits and "_", starting with a letter (at most 64).');
  }
  if (Object.hasOwn(defaultSchemaSpec.blocks, type) || Object.hasOwn(defaultSchemaSpec.atoms, type)) {
    invalid(`"${type}" is a built-in type.`, "Pick another name for the custom block.");
  }
  if (typeof spec !== "object" || spec === null) invalid(`Block "${type}" has no spec.`, 'Pass spec: { kind: "atom", attrs: { ... } }.');
  if (spec.kind !== "text" && spec.kind !== "container" && spec.kind !== "atom") {
    invalid(`Block "${type}" has kind ${JSON.stringify(spec.kind)}.`, 'Use "text", "container" or "atom".');
  }
  const attrs: Record<string, AttrSpec> = {};
  for (const [name, attr] of Object.entries(spec.attrs ?? {})) {
    if (typeof attr?.validate !== "function") {
      invalid(`Attr "${name}" of block "${type}" has no validate function.`, "Attrs come from documents, peers and agents: give every attr a validate that checks its type and size.");
    }
    if (attr.default !== undefined && !safeValidator(attr.validate)(attr.default)) {
      invalid(`The default of attr "${name}" of block "${type}" fails its own validate.`, "Make the default a valid value.");
    }
    attrs[name] = { ...attr, validate: safeValidator(attr.validate) };
  }
  if (input.element !== undefined && (typeof input.element !== "string" || !isCustomElementName(input.element))) {
    invalid(`${JSON.stringify(input.element)} is not a valid custom element name.`, 'Use lower case ASCII with a hyphen, e.g. "my-chart".');
  }
  for (const key of ["toMarkdown", "fromMarkdown", "toHTML", "toInlines"] as const) {
    if (input[key] !== undefined && typeof input[key] !== "function") invalid(`${key} of block "${type}" is not a function.`, `Pass a function or leave ${key} out.`);
  }
  const commands = new Map<string, BlockCommand>();
  for (const [name, command] of Object.entries(input.commands ?? {})) {
    if (!COMMAND_NAME.test(name)) invalid(`Command name ${JSON.stringify(name)} of block "${type}" is not valid.`, "Use letters and digits, starting with a letter, e.g. insertChart.");
    if (typeof command !== "function") invalid(`Command "${name}" of block "${type}" is not a function.`, "Pass a function (context, args) => Result<BlockEdit>.");
    commands.set(name, command);
  }
  return Object.freeze({
    ...input,
    spec: Object.freeze({ ...spec, attrs: Object.freeze(attrs) }),
    commands,
  });
}

/**
 * A schema spec with custom blocks added. Each one is allowed wherever a paragraph is: at the top
 * level and in every non-list container that takes the default block (blockquote, list items).
 */
export function schemaWithBlocks(base: SchemaSpec, blocks: readonly BlockDefinition[]): SchemaSpec {
  if (blocks.length === 0) return base;
  const added = blocks.map((block) => block.type);
  const types = new Set<string>();
  for (const type of added) {
    if (types.has(type)) invalid(`Block type "${type}" is defined twice.`, "Pass each custom block once.");
    if (Object.hasOwn(base.blocks, type) || Object.hasOwn(base.atoms, type)) invalid(`Block type "${type}" is already in the schema.`, "Pick another name for the custom block.");
    types.add(type);
  }
  const specs: Record<string, BlockSpec> = {};
  for (const [type, spec] of Object.entries(base.blocks)) {
    const takesParagraphs = spec.kind === "container" && !spec.list && spec.children?.includes(base.defaultBlock);
    specs[type] = takesParagraphs ? { ...spec, children: [...spec.children!, ...added] } : spec;
  }
  for (const block of blocks) specs[block.type] = block.spec;
  return { ...base, blocks: specs, topLevel: [...base.topLevel, ...added] };
}

/** Every command the blocks bring, by name. Throws when two blocks, or a block and a built-in command, share a name. */
export function blockCommands(blocks: readonly BlockDefinition[], builtIn: readonly string[]): ReadonlyMap<string, BlockCommand> {
  const commands = new Map<string, BlockCommand>();
  const taken = new Set(builtIn);
  for (const block of blocks) {
    for (const [name, command] of block.commands) {
      if (taken.has(name) || commands.has(name)) invalid(`Command "${name}" of block "${block.type}" is already defined.`, "Give the command a name no other block or built-in command uses.");
      commands.set(name, command);
    }
  }
  return commands;
}

