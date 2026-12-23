import { expect, test } from "vitest";
import { keptState, readNote } from "../src/kept-draft.ts";

test("the page says where the draft is, and when it isn't kept", () => {
  expect(keptState(undefined)).toMatch(/is kept in this browser/);
  expect(keptState("storage-full")).toMatch(/storage is full/);
  expect(keptState("storage-unavailable")).toMatch(/^Not kept/);
  expect(keptState("local-copy-unreadable")).toMatch(/^Not kept.*Start over/);
  expect(keptState("no-answer")).toMatch(/^Not kept.*didn't answer/);
});

test("a note an earlier version kept loses the kind it had in front of its reason", () => {
  const note = { alternatives: [], kind: "clearer" };
  expect(readNote({ ...note, reason: "Clearer: The plain word is easier to read." })).toEqual({ ...note, reason: "The plain word is easier to read." });
  expect(readNote({ ...note, reason: "Clearer" })).toEqual({ ...note, reason: "" });
  expect(readNote({ ...note, reason: "Grammar: is" })).toEqual({ ...note, reason: "Grammar: is" });
});

test("a stored note is read back, and anything else is left out", () => {
  const note = { reason: "agreement: is and are", alternatives: ["are"], skill: "plain", kind: "grammar" };
  expect(readNote(note)).toEqual(note);
  expect(readNote({ ...note, kind: "constructor", skill: 3 })).toEqual({ reason: note.reason, alternatives: note.alternatives });
  for (const value of [null, undefined, "text", 3, [], {}, { reason: 1, alternatives: [] }, { reason: "x", alternatives: [1] }]) expect(readNote(value)).toBeNull();
});
