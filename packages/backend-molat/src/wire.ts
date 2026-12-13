// molat-server's messages: a varUint tag, then a y-protocols payload. Everything read here comes from the network.
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";

export const messageType = { sync: 0, awareness: 1 } as const;
export const syncStep = { stateVector: 0, missing: 1, update: 2 } as const;

/**
 * Bytes a sync update message adds around the update: the message tag, the sync tag, and the update's length as a
 * varUint (at most 5 bytes below 32 GiB).
 */
export const syncUpdateFraming = 7;

/** Presence entries one message may list; molat-server sends one per present client. */
export const maxAwarenessEntries = 10_000;
/** Deepest JSON nesting a presence state may have, as molat-server allows. */
export const maxPresenceDepth = 32;

export type Incoming =
  | { readonly kind: "sync"; readonly step: number; readonly payload: Uint8Array }
  | { readonly kind: "awareness"; readonly entries: readonly AwarenessEntry[] };

/** One client's presence, as y-protocols awareness carries it. `state` is parsed JSON, or null when it left. */
export interface AwarenessEntry {
  readonly clientId: number;
  readonly clock: number;
  readonly state: unknown;
}

export function syncMessage(step: number, payload: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  encoding.writeVarUint(encoder, step);
  encoding.writeVarUint8Array(encoder, payload);
  return encoding.toUint8Array(encoder);
}

/** An awareness message for one client. `json` is the state as JSON text, or "null" to leave. */
export function awarenessMessage(clientId: number, clock: number, json: string): Uint8Array {
  const inner = encoding.createEncoder();
  encoding.writeVarUint(inner, 1);
  encoding.writeVarUint(inner, clientId);
  encoding.writeVarUint(inner, clock);
  encoding.writeVarString(inner, json);
  const outer = encoding.createEncoder();
  encoding.writeVarUint(outer, messageType.awareness);
  encoding.writeVarUint8Array(outer, encoding.toUint8Array(inner));
  return encoding.toUint8Array(outer);
}

/** Reads one message from the server. Returns null for a message type this client doesn't use; throws on malformed input. */
export function readMessage(bytes: Uint8Array): Incoming | null {
  const decoder = decoding.createDecoder(bytes);
  const type = decoding.readVarUint(decoder);
  if (type === messageType.sync) {
    const step = decoding.readVarUint(decoder);
    const payload = decoding.readVarUint8Array(decoder);
    return { kind: "sync", step, payload };
  }
  if (type === messageType.awareness) return { kind: "awareness", entries: readAwareness(decoding.readVarUint8Array(decoder)) };
  return null;
}

function readAwareness(update: Uint8Array): AwarenessEntry[] {
  const decoder = decoding.createDecoder(update);
  const count = decoding.readVarUint(decoder);
  if (count > maxAwarenessEntries) throw new Error("too many presence entries in one message");
  const entries: AwarenessEntry[] = [];
  for (let i = 0; i < count; i++) {
    const clientId = decoding.readVarUint(decoder);
    const clock = decoding.readVarUint(decoder);
    const text = decoding.readVarString(decoder);
    if (!isNestingWithin(text, maxPresenceDepth)) throw new Error("presence state nested too deeply");
    entries.push({ clientId, clock, state: JSON.parse(text) as unknown });
  }
  return entries;
}

/** True when the JSON text never nests objects or arrays deeper than `max`. One pass, linear in the text. */
export function isNestingWithin(text: string, max: number): boolean {
  let depth = 0;
  let isInString = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isInString) {
      if (code === 0x5c) i += 1;
      else if (code === 0x22) isInString = false;
    } else if (code === 0x22) {
      isInString = true;
    } else if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth > max) return false;
    } else if (code === 0x7d || code === 0x5d) {
      depth -= 1;
    }
  }
  return true;
}
