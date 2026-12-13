import { describe, expect, test } from "vitest";
import { createPieceCleaner, hasUnsafeCharacter, isPlainText, truncateUnits } from "../src/plain-text.ts";
import { messageForFailure } from "../src/run-message.ts";

describe("plain text from an untrusted source", () => {
  test("control characters, U+FFFC and lone surrogates are unsafe; line breaks only when layout is allowed", () => {
    for (const bad of ["a\u0000b", "a\u007fb", "a￼b", "a\uD800b", "a\uDC00b", "a\uD800", "\uDC00\uD800"]) expect(hasUnsafeCharacter(bad, true), bad).toBe(true);
    expect(hasUnsafeCharacter("a\nb\tc")).toBe(true);
    expect(hasUnsafeCharacter("a\nb\tc", true)).toBe(false);
    expect(hasUnsafeCharacter("pair \u{1F600} ok")).toBe(false);
    expect(isPlainText("ok", 5)).toBe(true);
    expect(isPlainText("toolong", 5)).toBe(false);
    expect(isPlainText("", 5)).toBe(false);
    expect(isPlainText("", 5, true)).toBe(true);
  });

  test("the piece cleaner drops unsafe characters and turns a run of line breaks into one space", () => {
    const cleaner = createPieceCleaner();
    expect(cleaner.clean("A\u0000B￼C\u007f")).toBe("ABC");
    expect(cleaner.clean("one\r\n\r\ntwo\tthree")).toBe("one two three");
    expect(cleaner.clean("lone \uD800 and \uDC00 gone")).toBe("lone  and  gone");
  });

  test("a surrogate pair split across pieces is kept whole, and a lone half at the end is dropped", () => {
    const cleaner = createPieceCleaner();
    const [high, low] = ["\u{1F600}".charAt(0), "\u{1F600}".charAt(1)];
    expect(cleaner.clean(`smile ${high}`)).toBe("smile ");
    expect(cleaner.clean(`${low} done${high}`)).toBe("\u{1F600} done");
    expect(cleaner.clean("x")).toBe("x");
  });

  test("a line break at the end of one piece and the start of the next is still one space", () => {
    const cleaner = createPieceCleaner();
    expect(cleaner.clean("a\n")).toBe("a ");
    expect(cleaner.clean("\nb")).toBe("b");
  });
});

describe("cutting text to a number of UTF-16 units", () => {
  test("a pair is never cut in half, and short text is untouched", () => {
    const smile = "\u{1F600}";
    expect(truncateUnits("abc", 5)).toBe("abc");
    expect(truncateUnits("abcdef", 3)).toBe("abc");
    expect(truncateUnits(`${"a".repeat(127)}${smile}`, 128)).toBe("a".repeat(127));
    expect(truncateUnits(`${"a".repeat(126)}${smile}`, 128)).toBe(`${"a".repeat(126)}${smile}`);
    expect(hasUnsafeCharacter(truncateUnits(smile.repeat(100), 129))).toBe(false);
  });
});

describe("the message when a run stops", () => {
  test("a cancelled run says so, even when a provider reported the cancel as an abort error", () => {
    const abort = new DOMException("The operation was aborted.", "AbortError");
    expect(messageForFailure(abort, true)).toBe("Cancelled.");
    expect(messageForFailure(new Error("network down"), false)).toBe("network down");
    expect(messageForFailure("not an error", false)).toBe("Something went wrong.");
    expect(messageForFailure(new Error(""), false)).toBe("Something went wrong.");
  });
});
