// Toggles in the demo, in a real browser: written with the keyboard only, opened and closed by each person for themselves.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

type Outline = string | Outline[];

/** The blocks after the welcome text: text, or what a toggle holds. */
const written = (page: Page, pane: "a" | "b" = "b"): Promise<Outline[]> =>
  page.evaluate((pane) => {
    const outline = (block: Block): Outline => (block.children ? block.children.map(outline) : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));
    const blocks = window.molatDemo[pane].doc.blocks;
    const at = (id: string) => blocks.findIndex((block) => block.id === id);
    return blocks.slice(at("start") + 1, at("note")).map(outline);
  }, pane);

const putCaret = (page: Page, blockId: string, offset: number) =>
  page.evaluate(({ blockId, offset }) => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const at = { blockId, offset };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: at, head: at } });
  }, { blockId, offset });

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  // The demo has more after its toggle: without that, the empty line `end` is next and last.
  await page.evaluate(() => window.molatDemo.a.apply({ ops: ["photo", "sides", "last"].map((blockId) => ({ type: "remove_block" as const, blockId })), actor: { kind: "user", id: "setup" } }));
  await expect(page.locator("#pane-b [data-block-id=photo]")).toHaveCount(0);
});

test("written with the keyboard: slash menu, title, body, closed and open again, and out", async ({ page }) => {
  await putCaret(page, "start", 20);
  await page.keyboard.press("Enter");
  await page.keyboard.type("/toggle");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Question");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Answer");
  await expect.poll(() => written(page)).toEqual([["Question", "Answer"]]);

  // Closed from inside, the caret goes on in the title.
  const answer = page.locator("#pane-a").getByText("Answer");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(answer).toBeHidden();
  await page.keyboard.type("?");
  await expect.poll(() => written(page)).toEqual([["Question?", "Answer"]]);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(answer).toBeVisible();

  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("after");
  await expect.poll(() => written(page)).toEqual([["Question?", "Answer"], "after"]);

  // Backspace at the start of the title takes the toggle away and keeps the text; undo brings it back.
  for (let i = 0; i < 2; i++) await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  await page.keyboard.press("Backspace");
  await expect.poll(() => written(page)).toEqual(["Question?", "Answer", "after"]);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => written(page)).toEqual([["Question?", "Answer"], "after"]);
});

test("the arrow keys pass a closed toggle, and one person opening it leaves the other's closed", async ({ page }) => {
  const [mine, theirs] = ["#pane-a", "#pane-b"].map((pane) => page.locator(`${pane} [data-block-id=more-text]`)) as [ReturnType<Page["locator"]>, ReturnType<Page["locator"]>];
  await expect(mine).toBeHidden();
  await putCaret(page, "more-title", 0);
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type("X");
  await expect.poll(() => page.locator("#pane-b [data-block-id=end]").textContent()).toBe("X");
  await expect(mine).toBeHidden();

  await page.locator("#pane-a [data-block-id=more] > button").click();
  await expect(mine).toBeVisible();
  await expect(theirs).toBeHidden();
  // The button left the caret where it was.
  await page.keyboard.type("Y");
  await expect.poll(() => page.locator("#pane-b [data-block-id=end]").textContent()).toBe("XY");
});

test("copying over a closed toggle takes what it hides along", async ({ page }) => {
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: { blockId: "start", offset: 0 }, head: { blockId: "end", offset: 0 } } });
  });
  const copied = await page.evaluate(() => {
    const data = new DataTransfer();
    document.querySelector("#pane-a .molat-view, #pane-a.molat-view")!.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return { text: data.getData("text/plain"), html: data.getData("text/html") };
  });
  expect(copied.text).toContain("Each person opens and closes it");
  expect(copied.html).toContain("Each person opens and closes it");
});

// `more` is closed in the demo: only its title shows, then the empty line `end`.
const more = (page: Page): Promise<Outline[]> =>
  page.evaluate(() => {
    const text = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");
    const { blocks } = window.molatDemo.b.doc;
    const at = blocks.findIndex((block) => block.id === "more");
    return at === -1 ? [] : [blocks[at]!.children!.map(text), ...blocks.slice(at + 1).map(text)];
  });

test("editing at the title of a closed toggle keeps what it hides", async ({ page }) => {
  await putCaret(page, "end", 0);
  await page.keyboard.type("after words");
  const title = page.locator("#pane-a [data-block-id=more-title]");
  const [was] = (await more(page)) as [string[]];
  const [name, ...hidden] = was as [string, ...string[]];
  const start = [was, "after words"];
  await expect.poll(() => more(page)).toEqual(start);
  const undo = async () => {
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => more(page)).toEqual(start);
  };

  await title.click({ clickCount: 3 });
  await page.keyboard.type("N");
  await expect.poll(() => more(page)).toEqual([["N", ...hidden], "after words"]);
  await undo();

  await title.click({ clickCount: 3 });
  await page.keyboard.press("Delete");
  await expect.poll(() => more(page)).toEqual([["", ...hidden], "after words"]);
  await page.keyboard.type("N");
  await expect.poll(() => more(page)).toEqual([["N", ...hidden], "after words"]);
  await page.keyboard.press("ControlOrMeta+z");
  await undo();

  const joined = [[name + hidden[0]!, ...hidden.slice(1)], "after words"];
  for (const key of ["ControlOrMeta+Delete", "Shift+ArrowRight Delete"]) {
    await putCaret(page, "more-title", name.length);
    for (const press of key.split(" ")) await page.keyboard.press(press);
    await expect.poll(() => more(page), key).toEqual(joined);
    await undo();
  }

  await putCaret(page, "end", 0);
  await page.keyboard.press("ControlOrMeta+Backspace");
  await expect.poll(() => more(page)).toEqual([[...was.slice(0, -1), was.at(-1)! + "after words"]]);
  await undo();
});

test("a new title for a closed toggle keeps what it hides, whatever comes after it", async ({ page }) => {
  const texts = () => page.evaluate(() => {
    const line = (block: Block): Outline => (block.children ? block.children.map(line) : block.content ? block.content.map((inline) => ("text" in inline ? inline.text : "")).join("") : block.type);
    return window.molatDemo.b.doc.blocks.slice(0, 3).map(line);
  });
  const line = (id: string): Block => ({ id: `x-${id}`, type: "paragraph", content: [{ text: id }] });
  const closed = (id: string, ...children: Block[]): Block => ({ id, type: "toggle", children });
  const table: Block = { id: "x", type: "table", children: [{ id: "x-row", type: "table_row", children: [{ id: "x-cell", type: "table_cell", children: [line("words")] }] }] };
  const cases: [string, Block[], Outline[]][] = [
    ["divider", [closed("x-t", line("title"), line("hidden")), { id: "x", type: "horizontal_rule" }, line("next")], [["New", "hidden"], "horizontal_rule", "next"]],
    ["table", [closed("x-t", line("title"), line("hidden")), table, line("next")], [["New", "hidden"], ["table_column", [["words"]]], "next"]],
    ["title that is a toggle", [closed("x-t", closed("x-in", line("title"), line("inner")), line("hidden")), line("next"), line("last")], [[["New", "inner"], "hidden"], "next", "last"]],
    ["toggle with a divider for a title", [closed("x-t", line("title"), line("hidden")), closed("x-u", { id: "x-rule", type: "horizontal_rule" }, line("under")), line("next")], [["New", "hidden"], ["horizontal_rule", "under"], "next"]],
    ["divider that ends the document", [closed("x-t", line("title"), line("hidden"), line("more")), { id: "x", type: "horizontal_rule" }], [["New", "hidden", "more"], "horizontal_rule"]],
    ["picture that ends the document", [closed("x-t", line("title"), line("hidden"), line("more")), { id: "x", type: "image", attrs: { src: "/x.png", alt: "x" } }], [["New", "hidden", "more"], "image"]],
  ];
  for (const [name, blocks, expected] of cases) {
    await page.evaluate(({ json, isWhole }) => {
      const blocks: Block[] = JSON.parse(json);
      const editor = window.molatDemo.b;
      const removed = editor.doc.blocks.flatMap(({ id }) => (isWhole || id.startsWith("x") ? [{ type: "remove_block" as const, blockId: id }] : []));
      editor.apply({ ops: [...removed, ...blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block }))], actor: editor.actor });
    }, { json: JSON.stringify(blocks), isWhole: name.includes("ends the document") });
    await page.locator("#pane-a [data-block-id=x-title]").click({ clickCount: 3 });
    await page.keyboard.type("New");
    await expect.poll(texts, name).toEqual(expected);
  }
});

for (const action of ["type", "paste", "cut", "Delete", "Backspace", "Enter"]) {
  test(`a closed toggle's title selected with a triple click, then ${action}: no hidden text goes, whatever is next`, async ({ page }) => {
    const p = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
    const closed = (id: string, ...children: Block[]): Block => ({ id, type: "toggle", children });
    const rule = (id: string): Block => ({ id, type: "horizontal_rule" });
    const followers: Record<string, Block[]> = {
      nothing: [],
      divider: [rule("rule")],
      "two dividers": [rule("rule"), rule("rule2")],
      image: [{ id: "picture", type: "image", attrs: { src: "/x.png", alt: "x" } }],
      table: [{ id: "table", type: "table", children: [{ id: "row", type: "table_row", children: [{ id: "cell", type: "table_cell", children: [p("words")] }] }] }],
      toggle: [closed("u", p("title-u"), p("hidden-u"))],
      "toggle that starts with a divider": [closed("u", rule("rule-u"), p("hidden-u"))],
    };
    const hidden = () => page.evaluate(() => {
      const found: string[] = [];
      const read = (block: Block): void => {
        if (block.id.startsWith("hidden")) found.push(`${block.id} ${(block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")}`);
        block.children?.forEach(read);
      };
      window.molatDemo.b.doc.blocks.forEach(read);
      return found;
    });
    const shape = () => page.evaluate(() => JSON.stringify(window.molatDemo.b.doc.blocks));
    // A toggle someone opened stays open by its id, and Enter in a title opens it: each case has its own ids.
    let run = 0;
    for (const [name, next] of Object.entries(followers)) {
      for (const last of [[], [p("after")]]) {
        for (const isNested of [false, true]) {
          const toggle = closed(`t${++run}`, isNested ? closed(`in${run}`, p("title"), p("hidden-in")) : p("title"), p("hidden-1"), p("hidden-2"));
          await page.evaluate((json) => {
            const editor = window.molatDemo.b;
            const blocks: Block[] = JSON.parse(json);
            const removed = editor.doc.blocks.map(({ id }) => ({ type: "remove_block" as const, blockId: id }));
            editor.apply({ ops: [...removed, ...blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block }))], actor: editor.actor });
          }, JSON.stringify([p("before"), toggle, ...next, ...last]));
          const what = `${isNested ? "in a toggle's title, " : ""}${name}${last.length ? ", then text" : ""}`;
          const [was, before] = [await hidden(), await shape()];
          await page.locator("#pane-a [data-block-id=title]").click({ clickCount: 3 });
          if (action === "type") await page.keyboard.type("N");
          else if (action === "cut") await page.keyboard.press("ControlOrMeta+x");
          else if (action === "paste") {
            await page.locator("#pane-a [role=textbox]").evaluate((el) => {
              const clipboardData = new DataTransfer();
              clipboardData.setData("text/plain", "N");
              el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
            });
          } else await page.keyboard.press(action);
          await expect.poll(shape, what).not.toBe(before);
          expect(await hidden(), what).toEqual(was);
        }
      }
    }
  });
}

test("the arrow keys pass what a closed toggle hides in columns, in a table and beside a picture", async ({ page }) => {
  const p = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
  const closed = (id: string, ...hidden: Block[]): Block => ({ id, type: "toggle", children: [p(`${id}-title`), ...hidden] });
  const picture = (id: string): Block => ({ id, type: "image", attrs: { src: "./hills.svg", alt: "x" } });
  const blocks: Block[] = [
    p("top"),
    closed("above", p("above-hidden")),
    { id: "columns", type: "column_layout", children: [{ id: "left", type: "layout_column", children: [p("left-text"), closed("in-left", p("left-hidden"))] }, { id: "right", type: "layout_column", children: [p("right-text")] }] },
    p("between"),
    { id: "table", type: "table", children: [{ id: "row", type: "table_row", children: [{ id: "c1", type: "table_cell", children: [closed("in-cell", p("cell-hidden"))] }, { id: "c2", type: "table_cell", children: [p("cell-text")] }] }] },
    closed("last-toggle", picture("hidden-picture")),
    picture("shown-picture"),
    p("bottom"),
  ];
  await page.evaluate((json) => {
    const editor = window.molatDemo.a;
    const next: Block[] = JSON.parse(json);
    const removed = editor.doc.blocks.map(({ id }) => ({ type: "remove_block" as const, blockId: id }));
    editor.apply({ ops: [...removed, ...next.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block }))], actor: { kind: "user", id: "setup" } });
  }, JSON.stringify(blocks));
  const at = () => page.evaluate(() => {
    const { selection } = window.molatDemo.a;
    return selection.kind === "text" ? selection.head.blockId : selection.blockIds.join();
  });
  const steps: [from: string, offset: number, key: string, to: string][] = [
    ["right-text", 0, "ArrowUp", "above-title"],
    ["in-left-title", 13, "ArrowDown", "between"],
    ["in-cell-title", 13, "ArrowRight", "cell-text"],
    ["cell-text", 0, "ArrowLeft", "in-cell-title"],
    ["last-toggle-title", 17, "ArrowRight", "shown-picture"],
  ];
  for (const [from, offset, key, to] of steps) {
    await putCaret(page, from, offset);
    await page.keyboard.press(key);
    expect(await at(), `${key} from ${from}`).toBe(to);
  }
  await page.keyboard.press("ArrowLeft");
  expect(await at(), "back from the picture").toBe("last-toggle-title");
  await expect(page.locator('#pane-a [data-toggle-open="true"]')).toHaveCount(0);
});

test("part of a title, or all of it, is copied and cut as plain text too", async ({ page }) => {
  const title = page.locator("#pane-a [data-block-id=more-title]");
  const text = (await title.textContent())!;
  const taken = (type: "copy" | "cut") => page.evaluate((type) => {
    const data = new DataTransfer();
    document.querySelector("#pane-a [role=textbox]")!.dispatchEvent(new ClipboardEvent(type, { clipboardData: data, bubbles: true, cancelable: true }));
    // A triple click on a line runs to the start of the next one that shows, here as anywhere: a cut takes that line break.
    return [data.getData("text/plain").replace(/\n$/, ""), data.getData("text/html").replace(/<[^>]*>/g, "")];
  }, type);
  for (const isOpen of [false, true]) {
    if (isOpen) await page.locator("#pane-a [data-block-id=more] > button").click();
    for (const type of ["copy", "cut"] as const) {
      await title.click({ clickCount: 3 });
      expect(await taken(type), `all, ${type}, open: ${isOpen}`).toEqual([text, text]);
      if (type === "cut") {
        // With that line break gone, the next line that shows moves up.
        await expect(title).toHaveText(isOpen ? /^Each person opens/ : "");
        await page.keyboard.press("ControlOrMeta+z");
      }
      await putCaret(page, "more-title", 0);
      for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight");
      expect(await taken(type), `part, ${type}, open: ${isOpen}`).toEqual(["This", "This"]);
      if (type === "cut") {
        await expect(title).toHaveText(text.slice(4));
        await page.keyboard.press("ControlOrMeta+z");
      }
      await expect(title).toHaveText(text);
    }
  }
});

type Selected = "select all" | "drag" | "drag from the title";

/** Selects in pane A, whose document becomes `blocks`, then cuts. Gives what the clipboard got, what was outlined and what is left. */
async function cutFrom(page: Page, blocks: Block[], how: Selected, from: string, to: string) {
  await page.evaluate((json) => {
    const editor = window.molatDemo.a;
    const next: Block[] = JSON.parse(json);
    const removed = editor.doc.blocks.map(({ id }) => ({ type: "remove_block" as const, blockId: id }));
    editor.apply({ ops: [...removed, ...next.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block }))], actor: { kind: "user", id: "setup" } });
  }, JSON.stringify(blocks));
  const start = page.locator(`#pane-a [data-block-id=${from}]`);
  await start.click();
  if (how === "select all") await page.keyboard.press("ControlOrMeta+a");
  else {
    const [a, b] = [(await start.boundingBox())!, (await page.locator(`#pane-a [data-block-id=${to}]`).boundingBox())!];
    await page.mouse.move(a.x + 1, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width - 5, b.y + b.height / 2, { steps: 4 });
    await page.mouse.up();
  }
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  return page.evaluate(() => {
    const outlined = [...document.querySelectorAll("#pane-a [data-type=toggle].molat-selected")].map((el) => el.getAttribute("data-block-id"));
    const data = () => new DataTransfer();
    const [copied, cut] = [data(), data()];
    const root = document.querySelector("#pane-a [role=textbox]")!;
    root.dispatchEvent(new ClipboardEvent("copy", { clipboardData: copied, bubbles: true, cancelable: true }));
    root.dispatchEvent(new ClipboardEvent("cut", { clipboardData: cut, bubbles: true, cancelable: true }));
    const words = (text: string) => text.match(/w\d/g) ?? [];
    return { outlined, copied: words(copied.getData("text/plain")), cut: words(cut.getData("text/html").replace(/<[^>]*>/g, " ")), left: words(JSON.stringify(window.molatDemo.a.doc.blocks).replace(/"id":"[^"]*"/g, "")) };
  });
}

test("everything selected takes what the last closed toggle hides, and a copy takes what a cut does", async ({ page }) => {
  const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
  const closed = (id: string, title: string, hidden: string): Block => ({ id, type: "toggle", children: [p(`${id}-title`, title), p(`${id}-hidden`, hidden)] });
  const rule: Block = { id: "rule", type: "horizontal_rule" };
  const [intro, one, two] = [p("intro", "w1"), closed("one", "w2", "w3"), closed("two", "w4", "w5")];
  const all = { outlined: ["one", "two"], copied: ["w1", "w2", "w3", "w4", "w5"], cut: ["w1", "w2", "w3", "w4", "w5"], left: [] };

  expect(await cutFrom(page, [intro, one, two], "select all", "intro", "")).toEqual(all);
  expect(await cutFrom(page, [intro, one, two, rule], "select all", "intro", "")).toEqual(all);
  expect(await cutFrom(page, [one, two], "select all", "two-title", "")).toEqual({ outlined: ["one", "two"], copied: all.copied.slice(1), cut: all.cut.slice(1), left: [] });
  expect(await cutFrom(page, [one], "select all", "one-title", "")).toEqual({ outlined: ["one"], copied: ["w2", "w3"], cut: ["w2", "w3"], left: [] });
  expect(await cutFrom(page, [intro, one, two], "drag", "intro", "two-title")).toEqual(all);

  // From a title past the divider after it: only the title is selected, whatever the browser's range runs over.
  expect(await cutFrom(page, [intro, two, rule], "drag from the title", "two-title", "rule")).toEqual({ outlined: [], copied: ["w4"], cut: ["w4"], left: ["w1", "w5"] });
});

test("with everything selected, a key press replaces the whole document", async ({ page }) => {
  for (const [key, left] of [["Delete", ""], ["Backspace", ""], ["x", "x"]] as const) {
    await page.evaluate((id) => {
      const editor = window.molatDemo.a;
      const removed = editor.doc.blocks.map((block) => ({ type: "remove_block" as const, blockId: block.id }));
      const text = (name: string): Block => ({ id: `${name}-${id}`, type: "paragraph", content: [{ text: name }] });
      const toggle: Block = { id: `toggle-${id}`, type: "toggle", children: [text("title"), text("hidden")] };
      editor.apply({ ops: [...removed, ...[text("intro"), toggle].map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block }))], actor: { kind: "user", id: "setup" } });
    }, key);
    await page.locator(`#pane-a [data-block-id=intro-${key}]`).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press(key);
    await expect.poll(() => page.evaluate(() => window.molatDemo.b.doc.blocks.map((block) => [block.type, (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")])), key).toEqual([["paragraph", left]]);
  }
});

test("deleting to the line's end before a closed toggle doesn't take its title apart", async ({ page }) => {
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: "lead", type: "paragraph", content: [{ text: "lead" }] } }, { type: "insert_block", parentId: null, index: 1, block: { id: "t", type: "toggle", children: [{ id: "t-title", type: "paragraph", content: [{ text: "title" }] }, { id: "t-body", type: "paragraph", content: [{ text: "body" }] }] } }], actor: editor.actor });
  });
  const first = () => page.evaluate(() => JSON.stringify(window.molatDemo.b.doc.blocks.slice(0, 3), (key, value) => (key === "attrs" ? undefined : value)));
  await expect.poll(first).toContain("lead");
  await putCaret(page, "lead", 4);
  await page.keyboard.press("Delete");
  const plain = await first();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(first).not.toBe(plain);
  await putCaret(page, "lead", 4);
  await page.keyboard.press("ControlOrMeta+Delete");
  await expect.poll(first).toBe(plain);
});

test("Shift+arrows go on past a closed toggle", async ({ page }) => {
  await putCaret(page, "end", 0);
  await page.keyboard.type("after");
  await putCaret(page, "more-title", 0);
  await page.keyboard.press("End");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(() => page.evaluate(() => window.molatDemo.a.selection)).toMatchObject({ kind: "text", head: { blockId: "end", offset: 2 } });
});

test("the button of a closed toggle shows that suggestions are under it", async ({ page }) => {
  const dot = () => page.evaluate(() => getComputedStyle(document.querySelector("#pane-a [data-block-id=more] > button")!, "::after").content);
  expect(await dot()).toBe("none");
  await page.evaluate(() => window.molatDemo.b.run("setSuggesting", { on: true }));
  await page.evaluate(() => {
    const editor = window.molatDemo.b;
    const at = { blockId: "more-text", offset: 4 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: at, head: at } });
    editor.run("insertText", { text: " new" });
  });
  await expect.poll(dot).toBe('""');
});
