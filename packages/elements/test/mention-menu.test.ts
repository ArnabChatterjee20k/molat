// @vitest-environment happy-dom
import { createEditor, type Block, type Editor } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import "../src/index.ts";
import type { MolatMentionMenu, PeopleSource, Person } from "../src/index.ts";
import { blockText } from "../src/doc-reading.ts";
import { cleanup, mount, settle } from "./dom.ts";
import { caret, paragraph } from "./editor.ts";

afterEach(cleanup);

type TriggerMenu = HTMLElement & { open: boolean };

const team: readonly Person[] = [
  { id: "u1", label: "Ada Lovelace", description: "Engines" },
  { id: "u2", label: "José Martín" },
  { id: "u3", label: "Bo Adams", description: "Design" },
];

async function mountMenus({ people = team as PeopleSource | null, block = paragraph("", undefined, "p1") as Block, offset = blockText(block).length } = {}) {
  let clock = 0;
  const editor = createEditor({ doc: { blocks: [block] }, selection: caret("p1", offset), now: () => (clock += 1000) });
  const controller: Editor = Object.assign(Object.create(editor) as Editor, { rectOf: () => ({ x: 100, y: 100, width: 0, height: 20 }) });
  const root = await mount(
    `<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu><molat-emoji-menu surface="surface"></molat-emoji-menu><molat-mention-menu surface="surface"></molat-mention-menu>`,
    controller,
  );
  const surface = root.querySelector<HTMLElement>("#surface")!;
  surface.focus();
  const element = root.querySelector<MolatMentionMenu>("molat-mention-menu")!;
  element.people = people;
  const menu = element.querySelector("ui-trigger-menu") as TriggerMenu;
  const slash = root.querySelector("molat-slash-menu ui-trigger-menu") as TriggerMenu;
  const list = document.querySelector('ui-trigger-menu-list[aria-label="People"]')!;
  const line = list.parentElement!.querySelector(".molat-slash-menu-empty")!;
  const type = async (text: string) => {
    for (const char of text) {
      editor.run("insertText", { text: char });
      await settle();
    }
  };
  const press = async (key: string) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    surface.dispatchEvent(event);
    await settle();
    return event;
  };
  const listed = () => [...list.querySelectorAll(".molat-slash-menu-label")].map((label) => label.textContent);
  const content = () => editor.doc.blocks[0]!.content;
  return { editor, element, menu, slash, list, line, type, press, listed, content };
}

const ada = { type: "mention", attrs: { id: "u1", label: "Ada Lovelace" } };

describe("<molat-mention-menu>", () => {
  test("opens at @ with everyone, and narrows by name, without accents, or by description", async () => {
    const { menu, type, listed, editor } = await mountMenus();
    await type("@");
    expect(menu.open).toBe(true);
    expect(listed()).toEqual(["Ada Lovelace", "José Martín", "Bo Adams"]);
    await type("ada");
    expect(listed()).toEqual(["Ada Lovelace", "Bo Adams"]);
    await type(" L");
    expect(listed()).toEqual(["Ada Lovelace"]);
    for (let i = 0; i < 5; i++) editor.run("deleteBackward");
    await type("jose");
    expect(listed()).toEqual(["José Martín"]);
  });

  test.each(["me@example.com", "a@b", "@ word", "@@"])("stays closed after %s", async (typed) => {
    const { menu, type } = await mountMenus();
    await type(typed);
    expect(menu.open).toBe(false);
  });

  test("never opens for an address", async () => {
    const { menu, type } = await mountMenus();
    const opened = vi.fn();
    menu.addEventListener("openchange", opened);
    await type("me@example.com");
    expect(opened).not.toHaveBeenCalled();
  });

  test("Enter puts a mention and a space in place of what was typed; one undo brings that back", async () => {
    const { editor, menu, type, press, content } = await mountMenus({ block: paragraph("Hi ", undefined, "p1") });
    await type("@ad");
    expect((await press("Enter")).defaultPrevented).toBe(true);
    expect(menu.open).toBe(false);
    expect(editor.doc.blocks).toHaveLength(1);
    expect(content()).toEqual([{ text: "Hi " }, ada, { text: " " }]);
    expect(editor.selection).toEqual(caret("p1", 5));
    editor.run("undo");
    expect(content()).toEqual([{ text: "Hi @ad" }]);
    editor.run("redo");
    expect(content()).toEqual([{ text: "Hi " }, ada, { text: " " }]);
  });

  test("adds no second space before one, and keeps the marks around it", async () => {
    const bold = [{ type: "bold" }];
    const { type, press, content } = await mountMenus({ block: paragraph("Hi  there", bold, "p1"), offset: 3 });
    await type("@ad");
    await press("Enter");
    expect(content()).toEqual([{ text: "Hi ", marks: bold }, { ...ada, marks: bold }, { text: " there", marks: bold }]);
  });

  test("Backspace after the space takes the mention whole", async () => {
    const { editor, type, press, content } = await mountMenus({ block: paragraph("Hi ", undefined, "p1") });
    await type("@ad");
    await press("Enter");
    editor.run("deleteBackward");
    expect(content()).toEqual([{ text: "Hi " }, ada]);
    editor.run("deleteBackward");
    expect(content()).toEqual([{ text: "Hi " }]);
  });

  test("while suggesting, the mention is suggested and one undo brings the text back", async () => {
    const { editor, type, press, content } = await mountMenus({ block: paragraph("Hi ", undefined, "p1") });
    editor.run("setSuggesting", { on: true });
    await type("@ad");
    const before = content();
    await press("Enter");
    const mention = content()!.find((inline) => "type" in inline && inline.type === "mention");
    expect(mention).toMatchObject(ada);
    expect(mention!.marks?.map((mark) => mark.type)).toEqual(["insertion"]);
    editor.run("undo");
    expect(content()).toEqual(before);
  });

  test.each([
    ["O'Br", "O’Brien"],
    ["O’Br", "O'Brien"],
    ["soren", "Søren"],
    ["yilmaz", "Ali Yılmaz"],
    ["strasse", "Straße"],
    ["lukasz", "Łukasz"],
  ])("%s finds %s", async (typed, label) => {
    const { type, listed } = await mountMenus({ people: [{ id: "x", label }, ...team] });
    await type(`@${typed}`);
    expect(listed()).toEqual([label]);
  });

  test("setting the same people again keeps the highlight where it is", async () => {
    const { element, type, press, content } = await mountMenus();
    await type("@");
    await press("ArrowDown");
    await press("ArrowDown");
    element.people = team.map((person) => ({ ...person }));
    await settle();
    await press("Enter");
    expect(content()![0]).toEqual({ type: "mention", attrs: { id: "u3", label: "Bo Adams" } });
    await type("@");
    element.people = [team[1]!];
    await settle();
    await press("Enter");
    expect(content()!.filter((inline) => !("text" in inline)).at(-1)).toEqual({ type: "mention", attrs: { id: "u2", label: "José Martín" } });
  });

  test("closes once what follows a name is plainly text, and Enter is the editor's", async () => {
    const { menu, type, press } = await mountMenus();
    await type("@Ada");
    expect(menu.open).toBe(true);
    await type(" said");
    expect(menu.open).toBe(false);
    await type(" so");
    expect(menu.open).toBe(false);
    expect((await press("Enter")).defaultPrevented).toBe(false);
    await type(" @bo");
    expect(menu.open).toBe(true);
  });

  test("stays closed in code", async () => {
    for (const block of [{ id: "p1", type: "code_block", content: [{ text: "x " }] }, paragraph("x ", [{ type: "code" }], "p1")]) {
      const { menu, type } = await mountMenus({ block });
      await type("@ad");
      expect(menu.open).toBe(false);
      await cleanup();
    }
  });
});

describe("people from a function", () => {
  const answers = () => {
    const calls: { query: string; signal: AbortSignal; answer(people: readonly Person[]): void; fail(): void }[] = [];
    const people: PeopleSource = (query, { signal }) => new Promise((resolve, reject) => calls.push({ query, signal, answer: resolve, fail: () => reject(new Error("offline")) }));
    return { calls, people };
  };

  test("a line says it is looking; an answer to an earlier query is dropped", async () => {
    const { calls, people } = answers();
    const { type, listed, line } = await mountMenus({ people });
    await type("@");
    expect(line.textContent).toBe("Looking for people…");
    await type("bo");
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    // Typing "b" alone was too short a pause to ask for.
    expect(calls.map((call) => call.query)).toEqual(["", "bo"]);
    expect(calls[0]!.signal.aborted).toBe(true);
    calls[1]!.answer([team[2]!]);
    await settle();
    calls[0]!.answer(team);
    await settle();
    expect(listed()).toEqual(["Bo Adams"]);
  });

  test("people who still fit stay listed while the next answer is on its way", async () => {
    const { calls, people } = answers();
    const { type, listed } = await mountMenus({ people });
    await type("@");
    calls[0]!.answer(team);
    await settle();
    await type("jo");
    expect(listed()).toEqual(["José Martín"]);
  });

  test("while nothing is listed yet, Enter is the editor's", async () => {
    const { menu, type, press } = await mountMenus({ people: () => new Promise(() => {}) });
    await type("@Ada said hello");
    expect((await press("Enter")).defaultPrevented).toBe(false);
    expect(menu.open).toBe(false);
  });

  test("closing the menu ends the lookup", async () => {
    const { calls, people } = answers();
    const { type, press } = await mountMenus({ people });
    await type("@");
    await press("Escape");
    expect(calls[0]!.signal.aborted).toBe(true);
  });

  test("a failure, a thrown error and an answer that isn't a list each show a quiet line", async () => {
    const failing: PeopleSource[] = [
      () => Promise.reject(new Error("offline")),
      () => {
        throw new Error("broken");
      },
      (async () => ({ people: [] })) as unknown as PeopleSource,
    ];
    for (const people of failing) {
      const { type, listed, line } = await mountMenus({ people });
      await type("@");
      expect(line.textContent).toBe("Couldn't load people.");
      expect(listed()).toEqual([]);
      await cleanup();
    }
  });
});

describe("Mention someone in the slash menu", () => {
  const labels = () => [...document.querySelectorAll(".molat-slash-menu-content:not(.molat-caret-menu-content) ui-trigger-menu-item")].map((item) => item.getAttribute("value"));

  test("opens the same menu", async () => {
    const { menu, slash, type, press, content } = await mountMenus({ block: paragraph("Hi ", undefined, "p1") });
    await type("/mention");
    await press("Enter");
    expect(slash.open).toBe(false);
    expect(menu.open).toBe(true);
    await type("ad");
    await press("Enter");
    expect(content()).toEqual([{ text: "Hi " }, ada, { text: " " }]);
  });

  test("without people neither is offered; setting people offers both", async () => {
    const { element, menu, type } = await mountMenus({ people: null });
    await type("@");
    expect(menu.open).toBe(false);
    await type(" /");
    expect(labels()).not.toContain("mention");
    element.people = team;
    await type("m");
    expect(labels()).toContain("mention");
  });
});

describe("people are untrusted", () => {
  const hostile = '<img src=x onerror="alert(1)">';

  test("names and descriptions show as text, and a long name is cut to one readable line", async () => {
    const people = [{ id: "u1", label: hostile, description: hostile }, { id: "u2", label: ` two\n\tlines ${"x".repeat(5000)}` }];
    const { type, press, list, listed, content } = await mountMenus({ people });
    await type("@");
    expect(list.querySelector("img, [onerror]")).toBeNull();
    expect(listed()[0]).toBe(hostile);
    expect(listed()[1]).toMatch(/^two lines x+$/);
    expect(listed()[1]!.length).toBeLessThanOrEqual(200);
    await press("Enter");
    expect(content()![0]).toEqual({ type: "mention", attrs: { id: "u1", label: hostile } });
  });

  test("a picture that can't load leaves the initial", async () => {
    const { type, list } = await mountMenus({ people: [{ id: "x", label: "Ada", avatar: "/nope.png" }] });
    await type("@");
    list.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(list.querySelector("img")).toBeNull();
    expect(list.querySelector(".molat-avatar")!.textContent).toBe("A");
  });

  test("only safe pictures are loaded", async () => {
    const people = ["https://example.com/a.png", "javascript:alert(1)", "data:image/svg+xml,<svg/>", '/a.png" onerror="alert(1)'].map((avatar, index) => ({ id: `u${index}`, label: `P${index}`, avatar }));
    const { type, list } = await mountMenus({ people });
    await type("@");
    expect([...list.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual(["https://example.com/a.png", '/a.png" onerror="alert(1)']);
    expect(list.querySelector("[onerror]")).toBeNull();
  });

  test("entries without an id or a name are left out", async () => {
    const people = [null, 4, {}, { id: 3, label: "Three" }, { id: "x", label: " " }, { id: "", label: "None" }, { id: "y", label: "\u200b" }, { id: "ok", label: "Fine" }] as unknown as Person[];
    const { type, listed } = await mountMenus({ people });
    await type("@");
    expect(listed()).toEqual(["Fine"]);
  });

  test("20,000 people and a long line cost little at each key, and at most 20 are listed", async () => {
    const people = Array.from({ length: 20_000 }, (_, index) => ({ id: `u${index}`, label: `Person ${index} ${"é".repeat(100)}` }));
    const { editor, type, listed } = await mountMenus({ people, block: paragraph("@ ".repeat(100_000), undefined, "p1") });
    await type("@");
    expect(listed()).toHaveLength(20);
    const { ms } = timeFastest(() => {
      for (const text of ["p", "e", "r"]) editor.run("insertText", { text });
      for (let i = 0; i < 3; i++) editor.run("deleteBackward");
    });
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
