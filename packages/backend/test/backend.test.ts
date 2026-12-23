import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isReviewId } from "@molat/engine";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  BackendError,
  backendErrorKinds,
  commentLimits,
  defaultMaxUpdateBytes,
  defaultTimeoutMs,
  isAnchorId,
  isBackendError,
  isSuggestionKind,
  maxPresenceStateBytes,
  presenceTiming,
  recoveryFor,
  replacedUpdateRetentionMs,
  suggestionDetailsLimits,
  type Backend,
  type BackendErrorKind,
  type ChannelLimits,
  type ChannelStatus,
  type CommentAnchor,
  type CommentStore,
  type DocumentStore,
  type PresenceChannel,
  type PresencePeer,
  type SuggestionDetails,
  type SuggestionDetailsInput,
  type SuggestionDetailsStore,
  type UpdateChannel,
} from "../src/index.ts";

const docs = join(import.meta.dirname, "../../../docs/backend");

/** The rows of the first Markdown table whose header starts with `firstHeader`, as arrays of cell text. */
function tableRows(markdown: string, firstHeader: string): string[][] {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`| ${firstHeader} |`));
  if (start < 0) throw new Error(`no table starting with "${firstHeader}"`);
  const rows: string[][] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) break;
    rows.push(line.split("|").slice(1, -1).map((cell) => cell.trim().replace(/^`|`$/g, "")));
  }
  return rows;
}

describe("BackendError", () => {
  it("carries its kind, retry hint and cause", () => {
    const cause = new Error("HTTP 429");
    const error = new BackendError("rate-limited", "slow down", { retryAfterMs: 5000, cause });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("BackendError");
    expect(error.kind).toBe("rate-limited");
    expect(error.retryAfterMs).toBe(5000);
    expect(error.cause).toBe(cause);
    expect(new BackendError("offline", "down").retryAfterMs).toBeUndefined();
  });

  it("is recognised by shape, so errors from another copy of the package count too", () => {
    expect(isBackendError(new BackendError("conflict", "changed"))).toBe(true);
    const fromAnotherCopy = Object.assign(new Error("gone"), { name: "BackendError", kind: "not-found" });
    expect(isBackendError(fromAnotherCopy)).toBe(true);
    expect(isBackendError(Object.assign(new Error("x"), { name: "BackendError", kind: "teapot" }))).toBe(false);
    expect(isBackendError(Object.assign(new Error("x"), { kind: "offline" }))).toBe(false);
    expect(isBackendError(new Error("plain"))).toBe(false);
    expect(isBackendError(null)).toBe(false);
    expect(isBackendError("BackendError")).toBe(false);
  });
});

describe("the docs match the code", () => {
  it("lists every error kind with the recovery recoveryFor gives it", () => {
    const rows = tableRows(readFileSync(join(docs, "errors.md"), "utf8"), "Kind");
    const documented = Object.fromEntries(rows.map(([kind, recovery]) => [kind, recovery]));
    const expected = Object.fromEntries(backendErrorKinds.map((kind: BackendErrorKind) => [kind, recoveryFor(kind)]));
    expect(documented).toEqual(expected);
  });

  it("states the numbers the editor uses", () => {
    const rows = tableRows(readFileSync(join(docs, "README.md"), "utf8"), "Name");
    expect(Object.fromEntries(rows.map(([name, value]) => [name, Number(value)]))).toEqual({
      defaultTimeoutMs,
      "presenceTiming.republishMs": presenceTiming.republishMs,
      "presenceTiming.staleAfterMs": presenceTiming.staleAfterMs,
      maxPresenceStateBytes,
      replacedUpdateRetentionMs,
      defaultMaxUpdateBytes,
    });
  });
});

describe("the optional stores", () => {
  it("states the limits the docs list", () => {
    const rows = tableRows(readFileSync(join(docs, "optional-stores.md"), "utf8"), "Name");
    expect(Object.fromEntries(rows.map(([name, value]) => [name, Number(value)]))).toEqual({
      ...Object.fromEntries(Object.entries(commentLimits).map(([name, value]) => [`commentLimits.${name}`, value])),
      ...Object.fromEntries(Object.entries(suggestionDetailsLimits).map(([name, value]) => [`suggestionDetailsLimits.${name}`, value])),
    });
  });

  it("accepts an id a mark can carry: 1 to 64 of A-Z a-z 0-9 _ -", () => {
    for (const id of ["a", "T-1_x", "A".repeat(64), "constructor"]) expect(isAnchorId(id), id).toBe(true);
    for (const id of ["", "a".repeat(65), "has space", "a/b", "a\n", "é", 5, null, undefined]) expect(isAnchorId(id), String(id)).toBe(false);
  });

  it("takes ids by the engine's own rule for marks", () => {
    expect(isAnchorId).toBe(isReviewId);
  });

  it("accepts a suggestion's kind that fits a label: one line of plain text, not blank, within its cap", () => {
    for (const kind of ["Grammar", "Stronger verb", "Größe", "文法", "constructor", "<b>x</b>", "👩‍💻", "k".repeat(64)]) expect(isSuggestionKind(kind), kind).toBe(true);
    for (const kind of ["", "  ", "\u00a0", "\u200b", "\u200d \ufe0f", "two\nlines", "two\r", "tab\there", "nul\0", "next\u0085line", "line\u2028break", "line\u2029break", "k".repeat(65), 5, null, undefined, ["Grammar"]]) {
      expect(isSuggestionKind(kind), JSON.stringify(kind)).toBe(false);
    }
  });

  it("anchors a comment thread by its quoted text and starting block, not by editor positions", () => {
    expectTypeOf<keyof CommentAnchor>().toEqualTypeOf<"quote" | "blockId">();
    expectTypeOf<CommentStore["get"]>().toEqualTypeOf<(threadId: string) => Promise<import("../src/index.ts").CommentThread | null>>();
  });

  it("keeps suggestion details beside the document, by suggestion id", () => {
    expectTypeOf<keyof SuggestionDetails>().toEqualTypeOf<"suggestion" | "kind" | "reason" | "alternatives" | "skill" | "createdAt">();
    expectTypeOf<keyof SuggestionDetailsInput>().toEqualTypeOf<"kind" | "reason" | "alternatives" | "skill">();
    expectTypeOf<SuggestionDetailsStore["get"]>().toEqualTypeOf<(documentId: string, suggestionId: string) => Promise<SuggestionDetails | null>>();
    expectTypeOf<Backend["suggestionDetails"]>().toEqualTypeOf<SuggestionDetailsStore | undefined>();
  });
});

describe("Backend", () => {
  it("needs only an identity, so local-only is a valid backend", () => {
    const localOnly = { identity: { actor: { kind: "user", id: "alice" } } } satisfies Backend;
    expect(localOnly.identity.actor.id).toBe("alice");
  });
});

describe("the contracts' shapes", () => {
  it("delivers live updates without a cursor: cursors come only from loadSince", () => {
    expectTypeOf<Parameters<Parameters<UpdateChannel["subscribe"]>[0]>>().toEqualTypeOf<[updates: readonly Uint8Array[]]>();
  });

  it("states the largest update up front, on the channel and in its status", () => {
    expectTypeOf<UpdateChannel["limits"]>().toEqualTypeOf<ChannelLimits | undefined>();
    expectTypeOf<ChannelStatus["limits"]>().toEqualTypeOf<ChannelLimits | undefined>();
    expectTypeOf<ChannelLimits["maxUpdateBytes"]>().toEqualTypeOf<number | undefined>();
  });

  it("lets a store create a document under an id it chooses, for a conflict's draft", () => {
    expectTypeOf<DocumentStore["create"]>().toEqualTypeOf<
      ((doc: import("@molat/engine").Doc) => Promise<{ readonly documentId: string; readonly version: string }>) | undefined
    >();
  });

  it("lets a presence publish fail, so the editor can send less", () => {
    expectTypeOf<ReturnType<PresenceChannel["publish"]>>().toEqualTypeOf<Promise<void>>();
  });

  it("carries the backend's own name and colour for a verified peer", () => {
    expectTypeOf<PresencePeer["displayName"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<PresencePeer["color"]>().toEqualTypeOf<string | undefined>();
  });
});
