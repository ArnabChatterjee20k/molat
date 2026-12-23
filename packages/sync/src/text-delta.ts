import * as Y from "yjs";
import { isSameJson } from "./peer-json.ts";
import type { DeltaOp } from "./segments.ts";
import type { ItemPart, UnheardChanges } from "./unheard-changes.ts";

/**
 * Whether a shared text shows this content: strings, embeds and shared types, as in Yjs's own
 * `toDelta`. A peer can store other kinds in a text (`ContentAny`, `ContentJSON`, `ContentBinary`,
 * `ContentDoc`). Yjs counts those in its indexes, but nothing shows them.
 */
export const isShownContent = (content: Y.Item["content"]): content is Y.ContentString | Y.ContentEmbed | Y.ContentType =>
  content instanceof Y.ContentString || content instanceof Y.ContentEmbed || content instanceof Y.ContentType;

/**
 * What a transaction changed in a shared text, like Yjs's `event.delta`, but only read. Yjs's own also
 * deletes formatting markers that look redundant. While an update waits for one it builds on, a marker
 * can look so although it is needed, and reading the change would delete it for everyone (#788).
 * Read it while the observers run: afterwards Yjs drops the deleted content.
 */
export function deltaOf(event: Y.YTextEvent): DeltaOp[] {
  return deltaFrom(event.target, (item) => [{ from: 0, to: item.length, isNew: event.adds(item), isRemoved: event.deletes(item) }]);
}

/** The same for what several transactions changed together. */
export function deltaSince(text: Y.Text, changes: UnheardChanges): DeltaOp[] {
  return deltaFrom(text, changes.partsOf);
}

function deltaFrom(text: Y.Text, partsOf: (item: Y.Item) => readonly ItemPart[]): DeltaOp[] {
  const delta: DeltaOp[] = [];
  const before = new Map<string, unknown>();
  const after = new Map<string, unknown>();
  /** The keys whose value here differs from before, with the new one. */
  const changed = new Map<string, unknown>();
  /** Whether formatting markers came since the last op, so the next can't be added to it. */
  let isApart = true;
  const push = (op: DeltaOp, formats: ReadonlyMap<string, unknown>): void => {
    const last = delta.at(-1);
    if (last !== undefined && !isApart) {
      let joined: DeltaOp | undefined;
      if ("delete" in last && "delete" in op) joined = { delete: last.delete + op.delete };
      else if ("retain" in last && "retain" in op) joined = { ...last, retain: last.retain + op.retain };
      else if ("insert" in last && "insert" in op && typeof last.insert === "string" && typeof op.insert === "string") joined = { ...last, insert: last.insert + op.insert };
      if (joined !== undefined) {
        delta[delta.length - 1] = joined;
        return;
      }
    }
    delta.push(formats.size === 0 || "delete" in op ? op : { ...op, attributes: Object.fromEntries([...formats].filter(([, value]) => "retain" in op || value !== null)) });
    isApart = false;
  };

  const take = (item: Y.Item, { from, to, isNew, isRemoved }: ItemPart): void => {
    const wasThere = !isNew && (!item.deleted || isRemoved);
    const { content } = item;
    if (content instanceof Y.ContentFormat) {
      const { key, value } = content as { key: string; value: unknown };
      if (wasThere) before.set(key, value);
      if (!item.deleted) after.set(key, value);
      if (!wasThere && item.deleted) return;
      const now = after.get(key) ?? null;
      if (isSameJson(before.get(key) ?? null, now)) changed.delete(key);
      else changed.set(key, now);
      isApart = true;
    } else if (isShownContent(content)) {
      if (isNew && !item.deleted) {
        if (content instanceof Y.ContentString) push({ insert: content.str.slice(from, to) }, after);
        else push({ insert: content.getContent()[0] as object }, after);
      } else if (wasThere && item.deleted) push({ delete: to - from }, changed);
      else if (wasThere) push({ retain: to - from }, changed);
    }
  };
  for (let item = text._start; item !== null; item = item.right) for (const part of partsOf(item)) take(item, part);
  while (delta.length > 0) {
    const last = delta.at(-1)!;
    if (!("retain" in last) || last.attributes !== undefined) break;
    delta.pop();
  }
  return delta;
}
