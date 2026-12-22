// Custom blocks: an app's own block type, defined once and understood by every Molat package.
// The definition is plain data plus functions, with no DOM: the view mounts `element`, writers
// call the serializers, and the editor exposes `commands` to people and agents alike.

import { commandNames } from "./commands.ts";
import { defaultSchemaSpec } from "./default-schema.ts";
import { MAX_ATTR_NESTING } from "./json.ts";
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

/** How a block is offered in the slash menu: picking it runs `command` with `args`. */
export interface BlockMenuEntry {
  /** Shown in the menu, e.g. "Poll". At most 80 characters. */
  readonly label: string;
  /** Other words that find it when typed after "/", e.g. ["survey", "vote"]. At most 20, each at most 40 characters. */
  readonly keywords?: readonly string[];
  /** Short text shown as its icon, e.g. "?" or "▶". At most 4 characters. Defaults to the label's first letter. */
  readonly icon?: string;
  /** A command of this block, or a built-in one, that inserts it. */
  readonly command: string;
  /** JSON arguments for the command. */
  readonly args?: Readonly<Record<string, JsonValue>>;
  /** One value to ask for before the command runs, passed as the argument `name`, e.g. { name: "url", label: "Paste a link" }. */
  readonly input?: BlockMenuInput;
}

/** A value a menu entry asks for: the slash menu shows a field labelled `label` and passes what's typed as `args[name]`. */
export interface BlockMenuInput {
  /** The command argument it fills, e.g. "url". Letters, digits and _, starting with a letter. */
  readonly name: string;
  /** Shown as the field's placeholder and accessible name, e.g. "Paste a link". At most 80 characters. */
  readonly label: string;
  /**
   * Set when the value is a web address, whatever the input is named: the slash menu then adds `https:` to an
   * address typed without a scheme and refuses an unsafe one, as for a link. An input named "url" counts as one already.
   */
  readonly isAddress?: boolean;
}

/** What an app passes to `defineBlock`. */
export interface BlockDefinitionInput {
  /** The block type stored in documents, e.g. "embed". Lower case, digits and "_"; must not be a built-in type. */
  readonly type: string;
  /** How the block sits in the schema. Every attr needs a `validate`: attrs arrive from documents, peers and agents. */
  readonly spec: BlockSpec;
  /** Custom element name the view mounts for the block, e.g. "my-chart". It gets the block's attrs as its `attrs` property. */
  readonly element?: string;
  /** The block as one line of plain Markdown. Markdown written with block ids names the block's type instead, and doesn't use it. */
  readonly toMarkdown?: (block: Block) => string;
  /** Attrs for a line of Markdown standing alone (a paragraph of its own), or null when the line isn't this block. */
  readonly fromMarkdown?: (line: string) => Attrs | null;
  /** The block as HTML. Escape everything taken from attrs. */
  readonly toHTML?: (block: Block) => string;
  /** The block as text, for formats that can't hold it (DOCX, plain text) and for undoing a paste back to text. */
  readonly toInlines?: (block: Block) => readonly Inline[];
  /** Commands that create or change this block, run with `editor.run(name, args)`. */
  readonly commands?: Readonly<Record<string, BlockCommand>>;
  /** Offers the block in the slash menu. */
  readonly menu?: BlockMenuEntry;
}

/** A checked block definition. Make one with `defineBlock`. */
export interface BlockDefinition extends Omit<BlockDefinitionInput, "commands"> {
  readonly commands: ReadonlyMap<string, BlockCommand>;
}

/**
 * Event a custom block's element dispatches to change its attrs: `detail.attrs` holds the attrs that change.
 * Dispatch it on the element itself (it needn't bubble), or from its shadow root with `composed: true`.
 */
export const ATTRS_CHANGE_EVENT = "molat-attrs-change";

const TYPE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const ARG_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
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

/**
 * Whether a value is plain JSON: finite numbers, strings, booleans, null, arrays and plain objects,
 * nested at most MAX_ATTR_NESTING deep. Iterative; a cycle or a shared object counts as not JSON.
 */
export function isJsonValue(value: unknown): value is JsonValue {
  const stack: [unknown, number][] = [[value, 1]];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const [item, depth] = stack.pop()!;
    if (item === null || typeof item === "string" || typeof item === "boolean") continue;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) return false;
      continue;
    }
    if (typeof item !== "object" || depth > MAX_ATTR_NESTING || seen.has(item)) return false;
    seen.add(item);
    if (Array.isArray(item)) {
      if (Object.getPrototypeOf(item) !== Array.prototype) return false;
      for (let i = 0; i < item.length; i++) {
        if (!Object.hasOwn(item, i)) return false;
        stack.push([item[i], depth + 1]);
      }
      continue;
    }
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) return false;
    for (const key of Reflect.ownKeys(item)) {
      if (typeof key !== "string") return false;
      const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
      if (!("value" in descriptor)) return false;
      stack.push([descriptor.value, depth + 1]);
    }
  }
  return true;
}

/**
 * A validator that refuses anything that isn't plain JSON before the author's check runs, and
 * treats a throw as "invalid", so a buggy or loose check can't break loading a document.
 */
function safeValidator(check: (value: JsonValue) => boolean): (value: JsonValue) => boolean {
  return (value) => {
    if (!isJsonValue(value)) return false;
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
  const attrs: Record<string, AttrSpec> = Object.create(null);
  for (const [name, attr] of Object.entries(spec.attrs ?? {})) {
    if (name === "__proto__") invalid(`Block "${type}" has an attr named "__proto__".`, "Pick another attr name.");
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
  const menu = input.menu === undefined ? undefined : checkMenu(type, input.menu, commands);
  return Object.freeze({
    ...input,
    ...(menu ? { menu } : {}),
    spec: Object.freeze({ ...spec, attrs: Object.freeze(attrs) }),
    commands,
  });
}

const isShortText = (value: unknown, max: number): value is string => typeof value === "string" && value.trim() !== "" && value.length <= max;

/** Checks a menu entry and returns a frozen copy. */
function checkMenu(type: string, menu: BlockMenuEntry, commands: ReadonlyMap<string, BlockCommand>): BlockMenuEntry {
  if (typeof menu !== "object" || menu === null) invalid(`The menu entry of block "${type}" is not an object.`, "Pass menu: { label, command }.");
  if (!isShortText(menu.label, 80)) invalid(`The menu label of block "${type}" is not 1 to 80 characters of text.`, 'Pass a short label, e.g. "Poll".');
  const keywords = menu.keywords ?? [];
  // No commas: the slash menu passes keywords as one comma-separated attribute.
  if (!Array.isArray(keywords) || keywords.length > 20 || !keywords.every((keyword) => isShortText(keyword, 40) && !keyword.includes(","))) {
    invalid(`The menu keywords of block "${type}" are not a list of up to 20 short words without commas.`, 'Pass e.g. keywords: ["survey", "vote"].');
  }
  if (menu.icon !== undefined && !isShortText(menu.icon, 4)) invalid(`The menu icon of block "${type}" is not 1 to 4 characters.`, 'Pass a short glyph, e.g. "?".');
  if (typeof menu.command !== "string" || (!commands.has(menu.command) && !(commandNames as readonly string[]).includes(menu.command))) {
    invalid(`The menu command ${JSON.stringify(menu.command)} of block "${type}" is not one of its commands or a built-in one.`, "Name a command from the block's commands.");
  }
  const args = menu.args ?? {};
  if (typeof args !== "object" || args === null || Array.isArray(args) || !isJsonValue(args)) invalid(`The menu args of block "${type}" are not a JSON object.`, "Pass args as a plain JSON object.");
  let copied: Record<string, JsonValue>;
  try {
    copied = JSON.parse(JSON.stringify(args)) as Record<string, JsonValue>;
  } catch {
    return invalid(`The menu args of block "${type}" are not JSON.`, "Pass args as a plain JSON object.");
  }
  const input = menu.input === undefined ? undefined : checkMenuInput(type, menu.input, copied);
  return Object.freeze({
    label: menu.label,
    keywords: Object.freeze([...keywords]),
    icon: menu.icon ?? Array.from(menu.label.trim())[0]!,
    command: menu.command,
    args: Object.freeze(copied),
    ...(input ? { input } : {}),
  });
}

function checkMenuInput(type: string, input: BlockMenuInput, args: Readonly<Record<string, JsonValue>>): BlockMenuInput {
  if (typeof input !== "object" || input === null) invalid(`The menu input of block "${type}" is not an object.`, 'Pass input: { name: "url", label: "Paste a link" }.');
  if (typeof input.name !== "string" || !ARG_NAME.test(input.name)) {
    invalid(`The menu input name ${JSON.stringify(input.name)} of block "${type}" is not a valid argument name.`, 'Use letters, digits and _, starting with a letter, e.g. "url".');
  }
  if (Object.hasOwn(args, input.name)) invalid(`The menu input "${input.name}" of block "${type}" is also in its args.`, "Leave it out of args: the input fills it.");
  if (!isShortText(input.label, 80)) invalid(`The menu input label of block "${type}" is not 1 to 80 characters of text.`, 'Pass a short label, e.g. "Paste a link".');
  if (input.isAddress !== undefined && typeof input.isAddress !== "boolean") {
    invalid(`The menu input "isAddress" of block "${type}" is not true or false.`, "Pass isAddress: true for a web address, or leave it out.");
  }
  return Object.freeze({ name: input.name, label: input.label, ...(input.isAddress === true ? { isAddress: true } : {}) });
}

/** Whether a value has the shape of inline content: text runs and atoms, with well-formed marks. */
function isInlineList(value: unknown): value is readonly Inline[] {
  if (!Array.isArray(value)) return false;
  const isRecord = (item: unknown): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item);
  const isMark = (mark: unknown) => isRecord(mark) && typeof mark.type === "string" && (mark.attrs === undefined || isRecord(mark.attrs));
  return value.every(
    (inline) =>
      isRecord(inline) &&
      (typeof inline.text === "string" || (inline.text === undefined && typeof inline.type === "string" && (inline.attrs === undefined || isRecord(inline.attrs)))) &&
      (inline.marks === undefined || (Array.isArray(inline.marks) && inline.marks.every(isMark))),
  );
}

/**
 * A custom block as text (its `toInlines`), or null when it has none. Output that throws, isn't
 * inline content, or is empty counts as none, so a buggy definition can't break a writer or paste.
 */
export function textFormOf(definition: BlockDefinition, block: Block): readonly Inline[] | null {
  if (!definition.toInlines) return null;
  try {
    const inlines = definition.toInlines(block);
    return isInlineList(inlines) && inlines.length > 0 ? inlines : null;
  } catch {
    return null;
  }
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

