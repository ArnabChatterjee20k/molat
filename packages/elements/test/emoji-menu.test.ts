// @vitest-environment happy-dom
import { createEditor, type Block, type Editor } from "@molat/engine";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import "../src/index.ts";
import { MolatEmojiMenu, type MolatEditor } from "../src/index.ts";
import { blockText } from "../src/doc-reading.ts";
import { emojiList, emojiNamed, findEmoji } from "../src/emoji-list.ts";
import { cleanup, mount, settle } from "./dom.ts";
import { caret, paragraph } from "./editor.ts";

afterEach(cleanup);

type TriggerMenu = HTMLElement & { open: boolean; api: { choose(value: string): boolean } };

async function mountMenus(block: Block = paragraph("", undefined, "p1"), offset = blockText(block).length) {
  let clock = 0;
  const editor = createEditor({ doc: { blocks: [block] }, selection: caret("p1", offset), now: () => (clock += 1000) });
  const controller: Editor = Object.assign(Object.create(editor) as Editor, { rectOf: () => ({ x: 100, y: 100, width: 0, height: 20 }) });
  const root = await mount(`<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu><molat-emoji-menu surface="surface"></molat-emoji-menu>`, controller);
  const surface = root.querySelector<HTMLElement>("#surface")!;
  surface.focus();
  const menu = root.querySelector("molat-emoji-menu ui-trigger-menu") as TriggerMenu;
  const slash = root.querySelector("molat-slash-menu ui-trigger-menu") as TriggerMenu;
  const type = async (text: string) => {
    for (const char of text) {
      editor.run("insertText", { text: char });
      await settle();
    }
  };
  const press = async (key: string) => {
    surface.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await settle();
  };
  const listed = () => [...document.querySelectorAll(".molat-caret-menu-content ui-trigger-menu-item .molat-slash-menu-label")].map((label) => label.textContent);
  const text = () => blockText(editor.doc.blocks[0]);
  return { root, editor, surface, menu, slash, type, press, listed, text };
}

// The list is loaded with a dynamic import; from here on it is there at once.
beforeAll(async () => {
  const { type, menu } = await mountMenus();
  await type(":sm");
  await vi.waitFor(() => expect(document.querySelectorAll(".molat-caret-menu-content ui-trigger-menu-item").length).toBeGreaterThan(0));
  expect(menu.open).toBe(true);
  await cleanup();
}, 30_000);

describe("the list of emoji", () => {
  test("holds one emoji a line, each with names of its own", () => {
    const isEmoji = new RegExp("^\\p{RGI_Emoji}$", "v");
    expect(emojiList.filter((emoji) => !isEmoji.test(emoji.text))).toEqual([]);
    expect(new Set(emojiList.map((emoji) => emoji.text)).size).toBe(emojiList.length);
    const names = emojiList.flatMap((emoji) => [emoji.name, ...emoji.otherNames]);
    expect(names.filter((name) => !/^[a-z0-9_+-]{1,48}$/.test(name))).toEqual([]);
    expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
    expect(emojiList.length).toBeGreaterThan(800);
  });

  test("puts the emoji named exactly that first, then popular ones, then those found by another word", () => {
    expect(findEmoji("smile", 3)[0]).toBe(emojiNamed("smile"));
    expect(findEmoji("he", 1)[0]!.text).toBe("❤️");
    expect(findEmoji("birthday", 5).map((emoji) => emoji.text)).toContain("🎂");
    expect(findEmoji("france", 1)[0]!.text).toBe("🇫🇷");
    expect(findEmoji("uk", 2).map((emoji) => emoji.text)).toEqual(["🇬🇧", "🇺🇦"]);
    expect(findEmoji("zzzz", 5)).toEqual([]);
    expect(findEmoji("", 5)).toHaveLength(5);
  });
});

describe("<molat-emoji-menu>", () => {
  test("opens at a colon and two letters, and lists what matches", async () => {
    const { menu, type, listed } = await mountMenus();
    await type(":");
    expect(menu.open).toBe(false);
    await type("s");
    expect(menu.open).toBe(false);
    await type("m");
    expect(menu.open).toBe(true);
    expect(listed().slice(0, 2)).toEqual([":smile:", ":smiley:"]);
    await type("irk");
    expect(listed()).toEqual([":smirk:", ":smirk_cat:"]);
  });

  test.each([":)", ":-)", "10:30", "at 10:30am", "http://example", "a:bcd", "::before", ": word", ":D", "std::vector"])("stays closed for %s", async (typed) => {
    const { menu, type, text } = await mountMenus();
    const opened: string[] = [];
    menu.addEventListener("openchange", () => opened.push(text()));
    await type(typed);
    expect(opened).toEqual([]);
    expect(text()).toBe(typed);
  });

  test("Enter puts the emoji in place of what was typed; one undo brings that back", async () => {
    const { editor, menu, type, press, text } = await mountMenus(paragraph("Hi ", undefined, "p1"));
    await type(":smi");
    await press("ArrowDown");
    await press("Enter");
    expect(menu.open).toBe(false);
    expect(text()).toBe("Hi 😃");
    expect(editor.selection).toEqual(caret("p1", 5));
    editor.run("undo");
    expect(text()).toBe("Hi :smi");
    editor.run("redo");
    expect(text()).toBe("Hi 😃");
  });

  test("the emoji keeps the marks of the text around it", async () => {
    const { editor, type, press } = await mountMenus(paragraph("Hi ", [{ type: "bold" }], "p1"));
    await type(":tada");
    await press("Enter");
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "Hi 🎉", marks: [{ type: "bold" }] }]);
  });

  test.each([":fire", ":fire:"])("%s gives an emoji the marks it was typed with, not those of the text beside it", async (typed) => {
    const bold = { type: "bold" };
    const bolded = await mountMenus();
    bolded.editor.run("toggleMark", { type: "bold" });
    await bolded.type(typed);
    if (bolded.menu.open) await bolded.press("Enter");
    await bolded.type("x");
    expect(bolded.editor.doc.blocks[0]!.content).toEqual([{ text: "🔥x", marks: [bold] }]);
    await cleanup();

    const plain = await mountMenus(paragraph("Hi", [bold], "p1"));
    plain.editor.run("toggleMark", { type: "bold" });
    await plain.type(` ${typed}`);
    if (plain.menu.open) await plain.press("Enter");
    await plain.type(" z");
    expect(plain.editor.doc.blocks[0]!.content).toEqual([{ text: "Hi", marks: [bold] }, { text: " 🔥 z" }]);
  });

  test("closes when the focus goes elsewhere", async () => {
    const { root, menu, type } = await mountMenus();
    const elsewhere = root.appendChild(document.createElement("input"));
    await type(":sm");
    expect(menu.open).toBe(true);
    elsewhere.focus();
    await settle();
    expect(menu.open).toBe(false);
  });

  test("Escape closes it, and typing on doesn't open it again", async () => {
    const { menu, type, press, text } = await mountMenus();
    await type(":sm");
    await press("Escape");
    expect(menu.open).toBe(false);
    await type("i");
    expect(menu.open).toBe(false);
    expect(text()).toBe(":smi");
  });

  test("says so when nothing matches", async () => {
    const { menu, surface, type } = await mountMenus();
    await type(":qqqq");
    expect(menu.open).toBe(true);
    expect(document.querySelector(".molat-caret-menu-content .molat-slash-menu-empty")!.textContent).toBe("No matching emoji");
    // Nothing can be chosen, so the keys are the editor's again.
    for (const key of ["Enter", "Tab", "ArrowUp", "ArrowDown"]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      surface.dispatchEvent(event);
      expect(event.defaultPrevented, key).toBe(false);
      await settle();
      expect(menu.open, key).toBe(false);
      await type("q");
      expect(menu.open, key).toBe(true);
    }
  });

  test("stays closed in a code block and in inline code", async () => {
    for (const block of [{ id: "p1", type: "code_block", content: [{ text: "x " }] }, paragraph("x ", [{ type: "code" }], "p1")]) {
      const { menu, type, press, text } = await mountMenus(block);
      await type(":smile:");
      expect(menu.open).toBe(false);
      expect(text()).toBe("x :smile:");
      await press("Escape");
      await cleanup();
    }
  });

  test("someone else typing :smile: neither opens it nor changes their text", async () => {
    const { editor, menu, text } = await mountMenus();
    for (const [index, char] of [...":smile:"].entries()) {
      editor.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: index, inlines: [{ text: char }] }], actor: { kind: "agent", id: "other" }, selectionAfter: caret("p1", index + 1) });
      await settle();
      expect(menu.open).toBe(false);
    }
    expect(text()).toBe(":smile:");
  });

  test("a read-only editor has no menu", async () => {
    const root = await mount(`<molat-editor id="notes" value='${JSON.stringify({ blocks: [paragraph(":sm", undefined, "p1")] })}' readonly></molat-editor><molat-emoji-menu surface="notes"></molat-emoji-menu>`, createEditor());
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    root.querySelector<MolatEmojiMenu>("molat-emoji-menu")!.controller = element.controller;
    await settle();
    const menu = root.querySelector("molat-emoji-menu ui-trigger-menu") as HTMLElement & { editor?: unknown };
    expect(menu.editor).toBeUndefined();
    element.readOnly = false;
    await settle();
    expect(menu.editor).toBeDefined();
  });
});

describe("an emoji's name written in full", () => {
  test.each([
    [":smile:", "😄"],
    [":+1:", "👍"],
    ["(:tada:", "(🎉"],
    ["well :100:", "well 💯"],
    [":SMILE:", "😄"],
  ])("%s becomes the emoji", async (typed, result) => {
    const { menu, type, text } = await mountMenus();
    await type(typed);
    expect(text()).toBe(result);
    expect(menu.open).toBe(false);
  });

  test.each([":nosuchemoji:", "a:smile:", "10:30:", "::", ":smile :", ":constructor:", ":__proto__:"])("%s stays as typed", async (typed) => {
    const { type, text } = await mountMenus();
    await type(typed);
    expect(text()).toBe(typed);
  });

  test("one undo gives the text back, and it stays; typing goes on after it", async () => {
    const { editor, type, text } = await mountMenus();
    await type("ok :fire:");
    expect(text()).toBe("ok 🔥");
    editor.run("undo");
    await settle();
    expect(text()).toBe("ok :fire:");
    await type("!");
    expect(text()).toBe("ok :fire:!");
  });
});

describe("Emoji in the slash menu", () => {
  const slashItem = () => document.querySelector<HTMLElement>('.molat-slash-menu-content ui-trigger-menu-item[value="emoji"]');
  const slashLabels = () => [...document.querySelectorAll<HTMLElement>(".molat-slash-menu-content:not(.molat-caret-menu-content) ui-trigger-menu-item")].map((item) => item.getAttribute("value"));

  test("opens the menu with popular emoji; what is typed narrows it, and Enter inserts", async () => {
    const { menu, slash, type, press, listed, text } = await mountMenus(paragraph("Hi ", undefined, "p1"));
    await type("/emo");
    expect(slash.open).toBe(true);
    await press("Enter");
    expect(slash.open).toBe(false);
    expect(menu.open).toBe(true);
    expect(text()).toBe("Hi :");
    expect(listed()[0]).toBe(":thumbsup:");
    await type("roc");
    expect(listed()[0]).toBe(":rocket:");
    await press("Enter");
    expect(text()).toBe("Hi 🚀");
  });

  test("Escape before typing leaves no colon behind", async () => {
    const { menu, type, press, text } = await mountMenus(paragraph("Hi ", undefined, "p1"));
    await type("/emoji");
    await press("Enter");
    await press("Escape");
    expect(menu.open).toBe(false);
    expect(text()).toBe("Hi ");
    await type(":)");
    expect(menu.open).toBe(false);
  });

  test("no colon stays behind when a space is typed or the caret goes elsewhere", async () => {
    const { editor, menu, type, press, text } = await mountMenus(paragraph("Hi ", undefined, "p1"));
    await type("/emoji");
    await press("Enter");
    await type(" ");
    expect(menu.open).toBe(false);
    expect(text()).toBe("Hi  ");
    await type("/emoji");
    await press("Enter");
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: caret("p1", 1) });
    await settle();
    expect(menu.open).toBe(false);
    expect(text()).toBe("Hi  ");
    expect(editor.selection).toEqual(caret("p1", 1));
  });

  test("Backspace takes the colon, and not one that was there before", async () => {
    const { editor, menu, type, press, text } = await mountMenus(paragraph("Hi : there", undefined, "p1"), 3);
    await type("/emoji");
    await press("Enter");
    expect(text()).toBe("Hi :: there");
    editor.run("deleteBackward");
    await settle();
    expect(menu.open).toBe(false);
    expect(text()).toBe("Hi : there");
  });

  test("is listed after the built-in blocks, only while the page has an emoji menu for this editor", async () => {
    const { root, type } = await mountMenus();
    await type("/");
    expect(slashLabels().slice(-2)).toEqual(["table_of_contents", "emoji"]);
    root.querySelector("molat-emoji-menu")!.remove();
    await type("e");
    expect(slashItem()).toBeNull();
  });

  test("is disabled in code", async () => {
    const { type } = await mountMenus({ id: "p1", type: "code_block", content: [{ text: "x " }] });
    await type("/");
    expect(slashItem()!.hasAttribute("disabled")).toBe(true);
  });
});

describe("two menus on one text box", () => {
  test("the text box points at the list of the one that is open", async () => {
    const { surface, type, press } = await mountMenus();
    await type("/he");
    expect(surface.getAttribute("aria-controls")).toBe(document.querySelector('ui-trigger-menu-list[aria-label="Blocks"]')!.id);
    await press("Escape");
    expect(surface.hasAttribute("aria-controls")).toBe(false);
    await type(" :sm");
    const list = document.querySelector('ui-trigger-menu-list[aria-label="Emoji"]')!;
    expect(surface.getAttribute("aria-controls")).toBe(list.id);
    await press("ArrowDown");
    expect(document.getElementById(surface.getAttribute("aria-activedescendant")!)?.textContent).toContain(":smiley:");
    await press("Escape");
    expect(surface.hasAttribute("aria-controls")).toBe(false);
  });
});

test("a long line of colons and letters costs little at each key", async () => {
  const { editor, type } = await mountMenus(paragraph(" :ab".repeat(100_000), undefined, "p1"));
  await type("c");
  const { ms } = timeFastest(() => {
    for (let i = 0; i < 10; i++) editor.run("insertText", { text: i % 2 ? ":" : "a" });
  });
  expect(ms).toBeLessThan(timeBudgetMs());
});
