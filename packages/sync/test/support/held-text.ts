// Lines that hold another line's text (#1067), written by hand: nothing in the product writes them yet.
import * as Y from "yjs";
import { holdEmbed, type Hold } from "../../src/segments.ts";

export const entry = (ydoc: Y.Doc, id: string): Y.Map<unknown> => ydoc.getMap<Y.Map<unknown>>("blocks").get(id)!;

type Place = NonNullable<Hold["place"]>;

/** Where the entry of a block says its text is. */
export function placeOf(ydoc: Y.Doc, block: string): Place | undefined {
  const [text, token] = [entry(ydoc, block)?.get("text"), entry(ydoc, block)?.get("boundary")];
  return typeof text === "string" && typeof token === "string" ? { text, token } : undefined;
}

/** Every boundary there is, also those of removed blocks. */
export function placesIn(ydoc: Y.Doc): Place[] {
  return [...ydoc.getMap<Y.Text>("texts")]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([text, shared]) => (shared.toDelta() as { insert: { boundary?: string } }[]).flatMap(({ insert: { boundary } }) => (boundary === undefined ? [] : [{ text, token: boundary }])));
}

/** Puts a marker for `block` in the text of `into`, after `offset` of its characters (at the end by default). */
export function putMarker(ydoc: Y.Doc, block: string, token: string, into: string, offset = Infinity, place = placeOf(ydoc, block)): void {
  const text = ydoc.getMap<Y.Text>("texts").get(entry(ydoc, into).get("text") as string)!;
  let index = 0;
  let at: number | undefined;
  let left = offset;
  for (const { insert } of text.toDelta() as { insert: string | { boundary?: string } }[]) {
    if (typeof insert !== "string") {
      if (at !== undefined && insert.boundary !== undefined) break;
      index += 1;
      if (insert.boundary !== undefined && insert.boundary === entry(ydoc, into).get("boundary")) at = index;
      continue;
    }
    if (at !== undefined) {
      const step = Math.min(left, insert.length);
      at = index + step;
      left -= step;
      if (left === 0) break;
    }
    index += insert.length;
  }
  text.insertEmbed(at!, holdEmbed({ block, token, ...(place === undefined ? {} : { place }) }));
}

/** What a join of `block` into the line of `into` will write when they are apart. */
export function joinApart(ydoc: Y.Doc, block: string, into: string, token = `${block}>${into}`): void {
  ydoc.transact(() => {
    putMarker(ydoc, block, token, into);
    entry(ydoc, block).set("joinedAt", token);
  });
}

/** The block whose text ends the line of `id`: where a join puts its marker. */
export function lastOfLine(ydoc: Y.Doc, id: string): string {
  const blocks = ydoc.getMap<Y.Map<unknown>>("blocks");
  const owners = new Map([...blocks].map(([block, stored]) => [stored.get("boundary"), block]));
  const held = new Map<string | undefined, string>();
  for (const text of ydoc.getMap<Y.Text>("texts").values()) {
    let owner: string | undefined;
    for (const { insert } of text.toDelta() as { insert: string | { boundary?: string; holds?: string; at?: string } }[]) {
      if (typeof insert === "string") continue;
      if (insert.boundary !== undefined) owner = owners.get(insert.boundary);
      else if (insert.holds !== undefined && blocks.get(insert.holds)?.get("joinedAt") === insert.at) held.set(owner, insert.holds);
    }
  }
  const passed = new Set([id]);
  for (let next = held.get(id); next !== undefined && !passed.has(next); next = held.get(next)) passed.add((id = next));
  return id;
}
