// What an author is called on screen, from names the app gives.
import { describe, expect, test } from "vitest";
import { authorName } from "../src/author-names.ts";

const shown = (name: string) => authorName({ kind: "user", id: "ada" }, () => name);

describe("authorName", () => {
  test.each(["ශ්\u200dරී Perera", "👩\u200d💻 Ada", "👩🏽\u200d🚀", "❤\ufe0f\u200d🔥", "علی\u200cرضا", "क्\u200dष"])("keeps the joiners a name is written with: %s", (name) => {
    expect(shown(name)).toBe(name);
  });

  test.each([
    ["Ada\u200dLovelace", "Ada Lovelace"],
    ["\u200dAda\u200c", "Ada"],
    ["👩\u200d", "👩"],
    ["Ada\u202e\u200b\n\tLove\u0000lace", "Ada Love lace"],
    ["\u200d\u200c\u200d", "ada"],
  ])("other characters that don't show become a space, or nothing at the ends", (name, expected) => {
    expect(shown(name)).toBe(expected);
  });
});
