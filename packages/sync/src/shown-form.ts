// The form a stored block is shown in when it breaks the schema where it is (see LAYOUT.md "Blocks the
// schema doesn't allow"). Two valid edits can combine into one: a list retyped while someone adds an
// item to it. The rule reads only what is stored and the type shown for the parent, so `readDoc` and
// every editor show the same document, and nobody has to write anything.
import { defaultSchemaSpec, type Attrs, type BlockKind, type BlockSpec, type Inline, type InlineAtom, type JsonValue, type Mark, type SchemaSpec, type TextRun } from "@molat/engine";
import { sameExtra, sameMarks } from "./layout.ts";
import { wellFormed } from "./peer-json.ts";

export interface TypeAndAttrs {
  readonly type: string;
  readonly attrs: Attrs | undefined;
}

/** What the text of a block type can't have: such marks are not shown, and such atoms show as text. */
export interface ContentLimits {
  hidesMark(type: string): boolean;
  /** The text an atom shows as, never empty; undefined for an atom the block can have. */
  textOf(atom: InlineAtom): string | undefined;
}

/** An atom shown as text: where it is stored, its text, and the marks shown on it (undefined once they changed). */
export interface AtomSpan {
  readonly at: number;
  readonly text: string;
  readonly marks: readonly Mark[] | undefined;
}

export interface ShownForms {
  /**
   * The type and attrs a block shows under a parent shown as `parentType` (null: the top level). A
   * type its parent doesn't allow shows as the first one it allows that takes what the block holds,
   * or, with none, as no type: the editor shows that anywhere, read-only. Attrs the shown type
   * can't have, and values it refuses, are left out. Returns `stored` itself when it fits.
   */
  typeUnder(parentType: string | null, stored: TypeAndAttrs, kind: BlockKind): TypeAndAttrs;
  /** What a block shown as `type` can't have in its text, or undefined when it can have everything. */
  limitsOf(type: string): ContentLimits | undefined;
}

/** Most of a custom atom's type name shown in its place. */
const placeholderNameLength = 60;

export function shownFormsOf(schema: SchemaSpec | undefined): ShownForms {
  const spec = schema ?? defaultSchemaSpec;
  // Types come from peers: looked up in Maps, so none resolves to a built-in.
  const blocks = new Map(Object.entries(spec.blocks));
  const marks = new Set(Object.keys(spec.marks));
  const atoms = new Set(Object.keys(spec.atoms));
  const allowedUnder = new Map<string | null, ReadonlySet<string> | undefined>([[null, new Set(spec.topLevel)]]);
  for (const [type, { children }] of blocks) allowedUnder.set(type, children === undefined ? undefined : new Set(children));

  const replacements = new Map<string, string[]>();
  /** The types a parent allows that take what a block of `type` holds. An atom block is only what its type says, so none stands in for it. */
  const replacementsFor = (parentType: string | null, allowed: ReadonlySet<string>, type: string, own: BlockSpec): readonly string[] => {
    const key = JSON.stringify([parentType, type]);
    let found = replacements.get(key);
    if (found === undefined) {
      found = [...allowed].filter((name) => {
        const other = blocks.get(name);
        if (other === undefined || other.kind !== own.kind || own.kind === "atom") return false;
        return own.kind === "text" || other.children === undefined || (own.children ?? []).every((child) => other.children!.includes(child));
      });
      replacements.set(key, found);
    }
    return found;
  };

  /** `attrs` as a block of type `as` can have them, or undefined when one it must have is missing. */
  const attrsFor = (as: BlockSpec, stored: TypeAndAttrs, from: BlockSpec): { attrs: Attrs | undefined } | undefined => {
    const specs = new Map(Object.entries(as.attrs ?? {}));
    const own = as === from ? undefined : new Set(Object.keys(from.attrs ?? {}));
    const kept: [string, JsonValue][] = [];
    let isWhole = true;
    for (const [name, value] of Object.entries(stored.attrs ?? {})) {
      const attr = specs.get(name);
      const isShown = attr === undefined ? own?.has(name) !== true : attr.validate === undefined || attr.validate(value);
      if (isShown) kept.push([name, value]);
      else isWhole = false;
    }
    const names = new Set(kept.map(([name]) => name));
    for (const [name, attr] of specs) if (attr.default === undefined && !names.has(name)) return undefined;
    return { attrs: isWhole ? stored.attrs : kept.length === 0 ? undefined : Object.fromEntries(kept) };
  };

  const limits = new Map<string, ContentLimits>();
  for (const [type, block] of blocks) {
    if (block.kind !== "text" || (block.marks === undefined && block.atoms === undefined)) continue;
    const allowedMarks = block.marks && new Set(block.marks);
    const allowedAtoms = block.atoms && new Set(block.atoms);
    limits.set(type, {
      hidesMark: (mark) => allowedMarks !== undefined && !allowedMarks.has(mark) && marks.has(mark),
      textOf: (atom) => (allowedAtoms === undefined || allowedAtoms.has(atom.type) || !atoms.has(atom.type) ? undefined : textOfAtom(atom, block.code === true)),
    });
  }

  return {
    typeUnder(parentType, stored, kind) {
      const own = blocks.get(stored.type);
      if (own === undefined) return stored;
      const untyped: TypeAndAttrs = { type: "", attrs: stored.attrs };
      if (own.kind !== kind) return untyped;
      const allowed = allowedUnder.get(parentType);
      const candidates = allowed === undefined || allowed.has(stored.type) ? [stored.type] : replacementsFor(parentType, allowed, stored.type, own);
      for (const type of candidates) {
        const fitting = attrsFor(blocks.get(type)!, stored, own);
        if (fitting === undefined) continue;
        return type === stored.type && fitting.attrs === stored.attrs ? stored : { type, attrs: fitting.attrs };
      }
      return untyped;
    },
    limitsOf: (type) => limits.get(type),
  };
}

function textOfAtom({ type, attrs }: InlineAtom, isCode: boolean): string {
  if (type === "hard_break") return isCode ? "\n" : " ";
  if (type === "mention") {
    const name = attrs?.label ?? attrs?.id;
    return `@${typeof name === "string" ? name : ""}`;
  }
  if (type === "math") return typeof attrs?.tex === "string" ? attrs.tex : "";
  // A custom atom has no text form this package knows: its name shows that something is there.
  return `[${wellFormed(type.slice(0, placeholderNameLength))}]`;
}

const isText = (inline: Inline): inline is TextRun => typeof (inline as TextRun).text === "string";

/** Text as a block with these limits shows it. Returns `content` itself when it can have all of it. */
export function shownContent(content: readonly Inline[], limits: ContentLimits): readonly Inline[] {
  if (!isHidingAny(content, limits)) return content;
  const shown: Inline[] = [];
  for (const inline of content) {
    const marks = (inline.marks ?? []).filter((mark) => !limits.hidesMark(mark.type));
    const { marks: _stored, ...rest } = inline;
    const text = isText(inline) ? undefined : limits.textOf(inline);
    const next = { ...(text === undefined ? rest : { text }), ...(marks.length > 0 ? { marks } : {}) } as Inline;
    const last = shown[shown.length - 1];
    if (last !== undefined && isText(last) && isText(next) && sameMarks(last.marks ?? [], next.marks ?? []) && sameExtra(last.extra, next.extra)) {
      shown[shown.length - 1] = { ...last, text: last.text + next.text };
    } else shown.push(next);
  }
  return shown;
}

/** Whether a block with these limits can't have some mark or atom of `content`. */
export function isHidingAny(content: readonly Inline[], limits: ContentLimits): boolean {
  return content.some((inline) => (!isText(inline) && limits.textOf(inline) !== undefined) || inline.marks?.some((mark) => limits.hidesMark(mark.type)) === true);
}

/** The atoms of `content` that show as text, in order. */
export function atomSpans(content: readonly Inline[], limits: ContentLimits): AtomSpan[] {
  const spans: AtomSpan[] = [];
  let at = 0;
  for (const inline of content) {
    const text = isText(inline) ? undefined : limits.textOf(inline);
    if (text !== undefined) spans.push({ at, text, marks: (inline.marks ?? []).filter((mark) => !limits.hidesMark(mark.type)) });
    at += isText(inline) ? inline.text.length : 1;
  }
  return spans;
}
