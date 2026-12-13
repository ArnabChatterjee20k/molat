// Everything the adapter reads from the network or from a stored cursor, with typical and hostile input.
import * as encoding from "lib0/encoding";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { decodeCursor, encodeCursor, maxCursorLength, reachedClocks } from "../src/cursor.ts";
import { awarenessMessage, maxAwarenessEntries, messageType, readMessage } from "../src/wire.ts";

function timed(run: () => void): number {
  run();
  const start = performance.now();
  run();
  return performance.now() - start;
}

function awarenessPayload(entries: { id: number; clock: number; json: string }[], count = entries.length): Uint8Array {
  const inner = encoding.createEncoder();
  encoding.writeVarUint(inner, count);
  for (const { id, clock, json } of entries) {
    encoding.writeVarUint(inner, id);
    encoding.writeVarUint(inner, clock);
    encoding.writeVarString(inner, json);
  }
  const outer = encoding.createEncoder();
  encoding.writeVarUint(outer, messageType.awareness);
  encoding.writeVarUint8Array(outer, encoding.toUint8Array(inner));
  return encoding.toUint8Array(outer);
}

describe("cursors", () => {
  it("round-trip a state vector, and belong to one document", () => {
    const cursor = encodeCursor("doc-1", new Map([[7, 12], [3_000_000_000, 4]]));
    expect(decodeCursor(cursor, "doc-1")).toEqual(new Map([[7, 12], [3_000_000_000, 4]]));
    expect(decodeCursor(cursor, "doc-2")).toBeNull();
  });

  it("refuses malformed, truncated and padded cursors", () => {
    const cursor = encodeCursor("doc", new Map([[1, 5]]));
    for (const bad of ["", "sv1.doc", "sv2.doc.AQEF", "sv1.doc.!!", `${cursor}AA`, cursor.slice(0, -1), "sv1.doc.AQEF.x", null, 42]) {
      expect(decodeCursor(bad, "doc"), String(bad)).toBeNull();
    }
  });

  it("reads a few hundred KB of garbage within the time budget", () => {
    const huge = `sv1.doc.${"A".repeat(maxCursorLength)}`;
    const long = `sv1.doc.${"_".repeat(300_000)}`;
    const elapsed = timed(() => {
      expect(decodeCursor(huge, "doc")).toBeNull();
      expect(decodeCursor(long, "doc")).toBeNull();
    });
    expect(elapsed).toBeLessThan(timeBudgetMs());
  });
});

describe("reached clocks", () => {
  it("count only clocks that follow on without a gap", () => {
    const doc = new Y.Doc();
    doc.clientID = 1;
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    for (const text of ["a", "b", "c"]) doc.getText("t").insert(0, text);
    // The server holds the first and third update; the third waits as pending.
    const withGap = Y.mergeUpdates([updates[0]!, updates[2]!]);
    expect(reachedClocks(withGap, new Map())).toEqual(new Map([[1, 1]]));
    expect(reachedClocks(Y.mergeUpdates(updates), new Map())).toEqual(new Map([[1, 3]]));
    expect(reachedClocks(updates[2]!, new Map([[1, 2]]))).toEqual(new Map([[1, 3]]));
  });
});

describe("server messages", () => {
  it("read presence entries", () => {
    const message = awarenessMessage(5, 2, JSON.stringify({ state: { cursor: 1 } }));
    expect(readMessage(message)).toEqual({ kind: "awareness", entries: [{ clientId: 5, clock: 2, state: { state: { cursor: 1 } } }] });
  });

  it("refuse deeply nested presence JSON, too many entries, and truncated messages, with their own errors", () => {
    const deep = "[".repeat(300_000);
    expect(() => readMessage(awarenessPayload([{ id: 1, clock: 1, json: deep }]))).toThrow("nested too deeply");
    expect(() => readMessage(awarenessPayload([], maxAwarenessEntries + 1))).toThrow("too many presence entries");
    expect(() => readMessage(new Uint8Array([messageType.sync, 2, 200]))).toThrow();
  });

  it("read a few hundred KB of the worst case within the time budget", () => {
    const deep = awarenessPayload([{ id: 1, clock: 1, json: `{"a":${"[".repeat(31)}${'"x",'.repeat(60_000)}0${"]".repeat(31)}}` }]);
    const nested = awarenessPayload([{ id: 1, clock: 1, json: "{".repeat(300_000) }]);
    const many = awarenessPayload(Array.from({ length: maxAwarenessEntries }, (_, id) => ({ id, clock: 1, json: "null" })));
    const elapsed = timed(() => {
      expect(readMessage(deep)?.kind).toBe("awareness");
      expect(() => readMessage(nested)).toThrow("nested too deeply");
      expect(readMessage(many)?.kind).toBe("awareness");
    });
    expect(elapsed).toBeLessThan(timeBudgetMs());
  });
});
