import * as Y from "yjs";

type RootKind = "map" | "text" | "array" | "xml";

/**
 * Changes `live` so its content equals `target`'s, in one transaction with `origin`, so peers receive one ordinary
 * update. Only what differs is changed, and text is edited in place, so an edit made concurrently elsewhere (an
 * offline client) still merges into the restored text. A root `target` doesn't have, or has empty, is emptied.
 */
export function restoreContent(live: Y.Doc, target: Y.Doc, origin: unknown): void {
  live.transact(() => {
    for (const name of new Set([...live.share.keys(), ...target.share.keys()])) {
      const kind = rootKind(live, name) ?? rootKind(target, name);
      if (kind === undefined) continue;
      const liveRoot = typedRoot(live, name, kind);
      const targetRoot = target.share.has(name) && rootKind(target, name) !== undefined ? typedRoot(target, name, kind) : undefined;
      if (liveRoot instanceof Y.Map) restoreMap(liveRoot, targetRoot instanceof Y.Map ? targetRoot : new Y.Map());
      else if (liveRoot instanceof Y.Text) restoreText(liveRoot, targetRoot instanceof Y.Text ? targetRoot : undefined);
      else if (liveRoot instanceof Y.Array) restoreList(liveRoot, targetRoot instanceof Y.Array ? targetRoot.toArray() : []);
      else if (liveRoot instanceof Y.XmlFragment) restoreList(liveRoot, targetRoot instanceof Y.XmlFragment ? targetRoot.toArray() : []);
    }
  }, origin);
}

/** The kind of a root, from its constructor once typed, or from its content while untyped; undefined when empty. */
function rootKind(doc: Y.Doc, name: string): RootKind | undefined {
  const root = doc.share.get(name);
  if (!root) return undefined;
  if (root instanceof Y.Map) return "map";
  if (root instanceof Y.Text) return "text";
  if (root instanceof Y.Array) return "array";
  if (root instanceof Y.XmlFragment) return "xml";
  for (let item = root._start; item !== null; item = item.right) {
    if (item.deleted) continue;
    const content = item.content;
    if (content instanceof Y.ContentString || content instanceof Y.ContentFormat || content instanceof Y.ContentEmbed) return "text";
    if (content instanceof Y.ContentType && (content.type instanceof Y.XmlElement || content.type instanceof Y.XmlText || content.type instanceof Y.XmlHook)) {
      return "xml";
    }
    return "array";
  }
  for (const item of root._map.values()) if (!item.deleted) return "map";
  return undefined;
}

function typedRoot(doc: Y.Doc, name: string, kind: RootKind): Y.Map<unknown> | Y.Text | Y.Array<unknown> | Y.XmlFragment {
  if (kind === "map") return doc.getMap(name);
  if (kind === "text") return doc.getText(name);
  if (kind === "array") return doc.getArray(name);
  return doc.getXmlFragment(name);
}

function restoreMap(live: Y.Map<unknown>, target: Y.Map<unknown>): void {
  for (const key of [...live.keys()]) if (!target.has(key)) live.delete(key);
  for (const [key, wanted] of target.entries()) {
    const current = live.get(key);
    if (live.has(key) && restoreInPlace(current, wanted)) continue;
    live.set(key, copyOf(wanted));
  }
}

/** XML attributes: those of an element, or of an XmlText. */
function restoreAttributes(live: Y.XmlElement | Y.XmlText, target: Y.XmlElement | Y.XmlText): void {
  const wanted = target.getAttributes() as Record<string, unknown>;
  for (const name of Object.keys(live.getAttributes())) if (!(name in wanted)) live.removeAttribute(name);
  for (const [name, value] of Object.entries(wanted)) {
    if (!isSameValue(live.getAttribute(name), value)) live.setAttribute(name, value as string);
  }
}

/**
 * Brings `current` to `wanted` without replacing it, when both are the same kind of shared type (or equal plain
 * values). Returns false when `current` must be replaced by a copy instead.
 */
function restoreInPlace(current: unknown, wanted: unknown): boolean {
  if (!(current instanceof Y.AbstractType) || !(wanted instanceof Y.AbstractType)) {
    return !(current instanceof Y.AbstractType) && !(wanted instanceof Y.AbstractType) && isSameValue(current, wanted);
  }
  if (current instanceof Y.XmlText && wanted instanceof Y.XmlText) {
    restoreAttributes(current, wanted);
    restoreText(current, wanted);
    return true;
  }
  if (current instanceof Y.XmlText || wanted instanceof Y.XmlText) return false;
  if (current instanceof Y.Text && wanted instanceof Y.Text) return restoreText(current, wanted), true;
  if (current instanceof Y.Map && wanted instanceof Y.Map) return restoreMap(current, wanted), true;
  if (current instanceof Y.Array && wanted instanceof Y.Array) return restoreList(current, wanted.toArray()), true;
  if (current instanceof Y.XmlElement && wanted instanceof Y.XmlElement) {
    if (current.nodeName !== wanted.nodeName) return false;
    restoreAttributes(current, wanted);
    restoreList(current, wanted.toArray());
    return true;
  }
  if (current instanceof Y.XmlHook || wanted instanceof Y.XmlHook) return false;
  if (current instanceof Y.XmlFragment && wanted instanceof Y.XmlFragment && !(current instanceof Y.XmlElement) && !(wanted instanceof Y.XmlElement)) {
    return restoreList(current, wanted.toArray()), true;
  }
  return false;
}

/** Could `current` be brought to `wanted` in place: the same plain value, or shared types restoreInPlace handles. */
function canRestoreInPlace(current: unknown, wanted: unknown): boolean {
  if (!(current instanceof Y.AbstractType) || !(wanted instanceof Y.AbstractType)) {
    return !(current instanceof Y.AbstractType) && !(wanted instanceof Y.AbstractType) && isSameValue(current, wanted);
  }
  if (current instanceof Y.XmlHook || wanted instanceof Y.XmlHook) return false;
  if (current instanceof Y.XmlElement && wanted instanceof Y.XmlElement) return current.nodeName === wanted.nodeName;
  return current.constructor === wanted.constructor;
}

/** An array or XML child list: keeps the longest matching start and end, replaces the middle. */
function restoreList(live: Y.Array<unknown> | Y.XmlFragment, wanted: unknown[]): void {
  const current = live.toArray() as unknown[];
  let start = 0;
  while (start < current.length && start < wanted.length && canRestoreInPlace(current[start], wanted[start])) start += 1;
  let end = 0;
  while (
    end < current.length - start &&
    end < wanted.length - start &&
    canRestoreInPlace(current[current.length - 1 - end], wanted[wanted.length - 1 - end])
  ) {
    end += 1;
  }
  for (let i = 0; i < start; i++) restoreInPlace(current[i], wanted[i]);
  for (let i = 1; i <= end; i++) restoreInPlace(current[current.length - i], wanted[wanted.length - i]);
  const removed = current.length - start - end;
  if (removed > 0) live.delete(start, removed);
  const inserted = wanted.slice(start, wanted.length - end).map(copyOf);
  if (inserted.length === 0) return;
  if (live instanceof Y.Array) live.insert(start, inserted);
  else live.insert(start, inserted as (Y.XmlElement | Y.XmlText)[]);
}

/** One position of a text: a UTF-16 code unit or an embed, with its formatting. */
interface TextUnit {
  insert: string | object;
  attributes: Record<string, unknown>;
}

function unitsOf(text: Y.Text | undefined): TextUnit[] {
  const units: TextUnit[] = [];
  if (!text) return units;
  for (const op of text.toDelta() as { insert: string | object; attributes?: Record<string, unknown> }[]) {
    const attributes = op.attributes ?? {};
    if (typeof op.insert === "string") for (let i = 0; i < op.insert.length; i++) units.push({ insert: op.insert[i]!, attributes });
    else units.push({ insert: op.insert, attributes });
  }
  return units;
}

function isSameInsert(a: TextUnit, b: TextUnit): boolean {
  if (typeof a.insert === "string" || typeof b.insert === "string") return a.insert === b.insert;
  return isSameValue(a.insert instanceof Y.AbstractType ? a.insert.toJSON() : a.insert, b.insert instanceof Y.AbstractType ? b.insert.toJSON() : b.insert);
}

const isHighSurrogate = (unit: TextUnit) => typeof unit.insert === "string" && /[\uD800-\uDBFF]/.test(unit.insert);
const isLowSurrogate = (unit: TextUnit) => typeof unit.insert === "string" && /[\uDC00-\uDFFF]/.test(unit.insert);

/** Edits `live` in place to `target`'s text and formatting: the differing middle is replaced, the rest reformatted. */
function restoreText(live: Y.Text, target: Y.Text | undefined): void {
  const current = unitsOf(live);
  const wanted = unitsOf(target);
  let start = 0;
  while (start < current.length && start < wanted.length && isSameInsert(current[start]!, wanted[start]!)) start += 1;
  // Never split a surrogate pair between the kept start and the replaced middle.
  if (start > 0 && start < Math.max(current.length, wanted.length) && isHighSurrogate(current[start - 1] ?? wanted[start - 1]!)) start -= 1;
  let end = 0;
  while (
    end < current.length - start &&
    end < wanted.length - start &&
    isSameInsert(current[current.length - 1 - end]!, wanted[wanted.length - 1 - end]!)
  ) {
    end += 1;
  }
  if (end > 0 && isLowSurrogate(current[current.length - end]!)) end -= 1;
  // Formatting of the kept start and end, run by run.
  const reformat = (from: number, to: number, offset: number) => {
    let i = from;
    while (i < to) {
      const change = attributeChange(current[i]!.attributes, wanted[i + offset]!.attributes);
      if (change === undefined) {
        i += 1;
        continue;
      }
      let j = i + 1;
      while (j < to && isSameValue(attributeChange(current[j]!.attributes, wanted[j + offset]!.attributes), change)) j += 1;
      live.format(i, j - i, change);
      i = j;
    }
  };
  reformat(0, start, 0);
  reformat(current.length - end, current.length, wanted.length - current.length);
  const removed = current.length - start - end;
  if (removed > 0) live.delete(start, removed);
  let at = start;
  for (let i = start; i < wanted.length - end; ) {
    const unit = wanted[i]!;
    if (typeof unit.insert !== "string") {
      live.insertEmbed(at, unit.insert instanceof Y.AbstractType ? unit.insert.clone() : unit.insert, { ...unit.attributes });
      at += 1;
      i += 1;
      continue;
    }
    let run = "";
    let j = i;
    while (j < wanted.length - end && typeof wanted[j]!.insert === "string" && isSameValue(wanted[j]!.attributes, unit.attributes)) run += wanted[j++]!.insert;
    // Explicit attributes, so the insert doesn't take on the formatting around it.
    live.insert(at, run, { ...unit.attributes });
    at += run.length;
    i = j;
  }
}

/** The `format` attributes that turn `from` into `to` (null removes one), or undefined when they already match. */
function attributeChange(from: Record<string, unknown>, to: Record<string, unknown>): Record<string, unknown> | undefined {
  const change: Record<string, unknown> = {};
  let isChanged = false;
  for (const name of Object.keys(from)) {
    if (!(name in to)) {
      change[name] = null;
      isChanged = true;
    }
  }
  for (const [name, value] of Object.entries(to)) {
    if (!isSameValue(from[name], value)) {
      change[name] = value;
      isChanged = true;
    }
  }
  return isChanged ? change : undefined;
}

/** A value to insert into `live`: shared types are copied, since they belong to the target document. */
function copyOf(value: unknown): unknown {
  return value instanceof Y.AbstractType ? value.clone() : value;
}

/** Deep equality of plain values as Yjs stores them: JSON-like values and Uint8Arrays. */
function isSameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((byte, i) => byte === b[i]);
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((item, i) => isSameValue(item, (b as unknown[])[i]));
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return aKeys.length === bKeys.length && aKeys.every((key) => Object.hasOwn(b, key) && isSameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}
