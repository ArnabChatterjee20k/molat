// @vitest-environment happy-dom
import { createEditor, defineBlock, fail, findPlace, ok, undo, type EditorChange } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import { editorTextAdapter, MolatSlashMenu } from "../src/index.ts";
import { blockText } from "../src/doc-reading.ts";
import { cleanup, mount, settle } from "./dom.ts";
import { caret, createTestEditor, paragraph } from "./editor.ts";

const nameBeforeHostMessage = "Remove the part before the @. It can hide which site this address goes to.";
const tooLongMessage = "This address is too long. Enter a shorter one.";

afterEach(cleanup);

type TriggerMenu = HTMLElement & { open: boolean; api: { choose(value: string): boolean; getQuery(): string } };

function setup(text = "") {
  const controller = createTestEditor({
    doc: { blocks: [paragraph(text, undefined, "p1")] },
    selection: caret("p1", text.length),
  });
  return { controller };
}

async function mountMenu(controller: ReturnType<typeof setup>["controller"]) {
  const root = await mount(`<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu>`, controller);
  const surface = root.querySelector<HTMLElement>("#surface")!;
  surface.focus();
  const menu = root.querySelector("ui-trigger-menu") as TriggerMenu;
  const type = async (text: string) => {
    for (const char of text) {
      controller.run("insertText", { text: char });
      await settle();
    }
  };
  const press = async (key: string) => {
    surface.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await settle();
  };
  const visibleItems = () =>
    [...document.querySelectorAll<HTMLElement>(".molat-slash-menu-content ui-trigger-menu-item")]
      .filter((item) => !item.hidden && item.style.display !== "none")
      .map((item) => item.getAttribute("value"));
  return { root, surface, menu, type, press, visibleItems };
}

describe("<molat-slash-menu>", () => {
  test("typing / opens a list of every block type", async () => {
    const { controller } = setup();
    const { menu, type, visibleItems } = await mountMenu(controller);
    await type("/");
    expect(menu.open).toBe(true);
    expect(visibleItems()).toEqual([
      "paragraph",
      "heading-1",
      "heading-2",
      "heading-3",
      "blockquote",
      "callout",
      "toggle",
      "code_block",
      "bullet_list",
      "ordered_list",
      "task_list",
      "horizontal_rule",
      "table_of_contents",
      "image",
      "video_player",
      "audio_player",
      "file_download",
      "columns-2",
      "columns-3",
      "table",
      "math_block",
      "math",
    ]);
  });

  test("typing after / narrows the list by name and keywords", async () => {
    const { controller } = setup();
    const { menu, type, visibleItems } = await mountMenu(controller);
    await type("/todo");
    expect(menu.api.getQuery()).toBe("todo");
    expect(visibleItems()).toEqual(["task_list"]);
  });

  test("Enter turns the block into the highlighted choice and removes /query", async () => {
    const { controller } = setup("Plan");
    const { menu, type, press } = await mountMenu(controller);
    await type(" /head");
    await press("ArrowDown");
    await press("Enter");

    expect(menu.open).toBe(false);
    expect(blockText(controller.doc.blocks[0])).toBe("Plan ");
    expect(controller.runs.at(-1)).toEqual({ command: "setBlockType", args: { type: "heading", attrs: { level: 2 } }, before: { ops: [{ type: "remove_inline", blockId: "p1", offset: 5, length: 5 }], selectionAfter: caret("p1", 5) } });
    expect(controller.doc.blocks[0]).toMatchObject({ type: "heading", attrs: { level: 2 } });
  });

  test("choosing a list runs toggleList", async () => {
    const { controller } = setup();
    const { menu, type } = await mountMenu(controller);
    await type("/");
    expect(menu.api.choose("bullet_list")).toBe(true);
    await settle();
    expect(controller.runs.at(-1)).toMatchObject({ command: "toggleList", args: { type: "bullet_list" }, before: { ops: [{ type: "remove_inline", blockId: "p1", offset: 0, length: 1 }] } });
    expect(blockText(controller.doc.blocks[0])).toBe("");
  });

  test("tries its choices only while it is open, and knows them when it opens again somewhere else", async () => {
    const controller = createTestEditor({
      doc: { blocks: [paragraph("", undefined, "p1"), { id: "c1", type: "code_block", content: [] }] },
      selection: caret("p1", 0),
    });
    const can = vi.spyOn(controller, "can");
    const { menu, type, press } = await mountMenu(controller);
    const item = (value: string) => document.querySelector(`.molat-slash-menu-content ui-trigger-menu-item[value="${value}"]`)!;
    await type("text");
    expect(can).not.toHaveBeenCalled();
    await type(" /");
    expect(menu.open).toBe(true);
    expect(item("blockquote").hasAttribute("disabled")).toBe(false);
    expect(item("math").hasAttribute("disabled")).toBe(false);
    await press("Escape");
    expect(menu.open).toBe(false);
    controller.select(caret("c1", 0));
    can.mockClear();
    await type("x");
    expect(can).not.toHaveBeenCalled();
    await type(" /");
    expect(menu.open).toBe(true);
    expect(item("math").hasAttribute("disabled")).toBe(true);
  });

  test("choices the editor can't run are disabled", async () => {
    const { controller } = setup();
    controller.refused.add("insertAtom");
    const { menu, type } = await mountMenu(controller);
    await type("/");
    const divider = document.querySelector<HTMLElement>('.molat-slash-menu-content ui-trigger-menu-item[value="horizontal_rule"]')!;
    expect(divider.hasAttribute("disabled")).toBe(true);
    expect(menu.api.choose("horizontal_rule")).toBe(false);
  });

  test("Escape closes it and typing on doesn't reopen it", async () => {
    const { controller } = setup();
    const { menu, type, press } = await mountMenu(controller);
    await type("/he");
    await press("Escape");
    expect(menu.open).toBe(false);
    await type("y");
    expect(menu.open).toBe(false);
  });

  test("a collaborator typing / doesn't open it", async () => {
    const { controller } = setup();
    const { menu } = await mountMenu(controller);
    controller.apply({
      ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "/" }] }],
      actor: { kind: "agent", id: "helper" },
      selectionAfter: caret("p1", 1),
    });
    await settle();
    expect(menu.open).toBe(false);
  });
});

describe("<molat-slash-menu> and the controller's actor", () => {
  async function mountOnEngine(actor: { kind: "user"; id: string }, text = "Plan") {
    let clock = 0;
    const editor = createEditor({ doc: { blocks: [{ id: "p1", type: "paragraph", content: text ? [{ text }] : [] }] }, selection: caret("p1", text.length), actor, now: () => (clock += 1000) });
    const controller = Object.assign(Object.create(editor) as typeof editor, { focus: () => {} });
    const root = await mount(`<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu>`, controller);
    root.querySelector<HTMLElement>("#surface")!.focus();
    const menu = root.querySelector("ui-trigger-menu") as TriggerMenu;
    const type = async (text: string) => {
      for (const char of text) {
        editor.run("insertText", { text: char });
        await settle();
      }
    };
    return { editor, menu, type };
  }

  test("removes /query and changes the block as the controller's actor, in one change that one undo takes back", async () => {
    const ana = { kind: "user", id: "ana" } as const;
    const { editor, menu, type } = await mountOnEngine(ana);
    await type(" /h2");
    const changes: EditorChange[] = [];
    editor.subscribe((change) => changes.push(change));
    expect(menu.api.choose("heading-2")).toBe(true);
    await settle();
    expect(changes.map((change) => [change.actor, change.transaction.ops.map((op) => op.type)])).toEqual([[ana, ["remove_inline", "set_block"]]]);
    expect(editor.doc.blocks[0]).toMatchObject({ type: "heading", attrs: { level: 2 }, content: [{ text: "Plan " }] });
    expect(undo(editor.state, { kind: "user", id: "ben" }).ok).toBe(false);
    editor.run("undo");
    expect(editor.doc.blocks[0]).toMatchObject({ type: "paragraph", content: [{ text: "Plan /h2" }] });
    expect(editor.selection).toEqual(caret("p1", 8));
  });

  test("the controller's actor typing / opens it", async () => {
    const { editor, menu } = await mountOnEngine({ kind: "user", id: "ana" }, "");
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "/" }] }], actor: { kind: "user", id: "ana" }, selectionAfter: caret("p1", 1) });
    await settle();
    expect(menu.open).toBe(true);
  });

  test("another actor typing / doesn't open it, even another person", async () => {
    const { editor, menu } = await mountOnEngine({ kind: "user", id: "ana" }, "");
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "/" }] }], actor: { kind: "user", id: "ben" }, selectionAfter: caret("p1", 1) });
    await settle();
    expect(menu.open).toBe(false);
  });
});

describe("surface", () => {
  test("takes an element or an id, since frameworks set a surface=\"id\" prop as the property", () => {
    const surface = document.body.appendChild(document.createElement("div"));
    surface.id = "typing-here";
    const menu = document.body.appendChild(document.createElement("molat-slash-menu"));
    menu.surface = "typing-here";
    expect(menu.getAttribute("surface")).toBe("typing-here");
    expect(menu.surface).toBe(surface);
    const other = document.body.appendChild(document.createElement("div"));
    menu.surface = other;
    expect(menu.surface).toBe(other);
  });
});

describe("editorTextAdapter", () => {
  test("reads the text before the caret in its block", () => {
    const { controller } = setup("Hello /wor");
    const surface = document.body.appendChild(document.createElement("div"));
    const adapter = editorTextAdapter(controller, surface);
    expect(adapter.textBefore(4)).toEqual({ text: "/wor", offset: 6 });
    expect(adapter.textBefore(100)).toEqual({ text: "Hello /wor", offset: 0 });
  });

  test("reports no selection while the surface isn't focused", () => {
    const { controller } = setup("Hi");
    const surface = document.body.appendChild(document.createElement("div"));
    surface.tabIndex = 0;
    const adapter = editorTextAdapter(controller, surface);
    expect(adapter.selection()).toBeNull();
    surface.focus();
    expect(adapter.selection()).toEqual({ start: 2, end: 2 });
  });

  test("replaces a range as one transaction and puts the caret after it", () => {
    const { controller } = setup("Hi /x");
    const adapter = editorTextAdapter(controller, document.body);
    adapter.replace({ start: 3, end: 5 }, "there");
    expect(blockText(controller.doc.blocks[0])).toBe("Hi there");
    expect(controller.selection).toEqual(caret("p1", 8));
    controller.run("undo");
    expect(blockText(controller.doc.blocks[0])).toBe("Hi /x");
  });

  test("turns editor changes into text edits, marked as the user's or not", () => {
    const { controller } = setup("ab");
    const adapter = editorTextAdapter(controller, document.body);
    const changes: unknown[] = [];
    const stop = adapter.subscribe((change) => changes.push(change));
    controller.run("insertText", { text: "c" });
    controller.apply({ ops: [{ type: "remove_inline", blockId: "p1", offset: 0, length: 1 }], actor: { kind: "agent", id: "a" } });
    controller.select(caret("p1", 0));
    stop();
    controller.run("insertText", { text: "z" });
    expect(changes).toEqual([
      { type: "input", inserted: "c", range: { start: 2, end: 2 }, user: true },
      { type: "input", inserted: "", range: { start: 0, end: 1 }, user: false },
      { type: "selection" },
    ]);
  });
});

describe("<molat-slash-menu> with custom blocks", () => {
  const poll = defineBlock({
    type: "poll",
    spec: { kind: "atom", attrs: { question: { default: "", validate: (value) => typeof value === "string" && value.length <= 200 } } },
    menu: { label: "Poll <b>", keywords: ["survey", "vote"], icon: "?", command: "insertPoll", args: { question: "Lunch?" } },
    commands: {
      insertPoll: (context, args) => {
        if (context.selection.kind !== "text") return fail("command_not_applicable", "insertPoll needs a caret.");
        const place = findPlace(context.doc, context.selection.head.blockId)!;
        return ok({ ops: [{ type: "insert_block", parentId: place.parentId, index: place.index + 1, block: { id: context.createBlockId(), type: "poll", attrs: { question: String(args.question) } } }] });
      },
    },
  });
  const quiet = defineBlock({ type: "quiet", spec: { kind: "atom" } });

  async function mountWithBlocks() {
    const editor = createEditor({ blocks: [poll, quiet], doc: { blocks: [{ id: "p1", type: "paragraph", content: [] }] } });
    const root = await mount(`<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu>`, editor);
    const element = root.querySelector("molat-slash-menu")!;
    element.blocks = [poll, quiet];
    root.querySelector<HTMLElement>("#surface")!.focus();
    const menu = root.querySelector("ui-trigger-menu") as TriggerMenu;
    const type = async (text: string) => {
      for (const char of text) {
        editor.run("insertText", { text: char });
        await settle();
      }
    };
    const items = () => [...document.querySelectorAll<HTMLElement>(".molat-slash-menu-content ui-trigger-menu-item")];
    const visibleItems = () => items().filter((item) => !item.hidden && item.style.display !== "none").map((item) => item.getAttribute("value"));
    return { editor, menu, type, items, visibleItems };
  }

  test("lists the built-ins, then blocks with a menu entry, with their label and icon escaped", async () => {
    const { type, items, visibleItems } = await mountWithBlocks();
    await type("/");
    expect(visibleItems().slice(-2)).toEqual(["math", "block:poll"]);
    const item = items().find((candidate) => candidate.getAttribute("value") === "block:poll")!;
    expect(item.getAttribute("label")).toBe("Poll <b>");
    expect(item.querySelector("b")).toBeNull();
    expect(item.querySelector(".molat-glyph")!.textContent).toBe("?");
    expect(item.hasAttribute("disabled")).toBe(false);
  });

  test("finds a block by its keywords", async () => {
    const { type, visibleItems } = await mountWithBlocks();
    await type("/vote");
    expect(visibleItems()).toEqual(["block:poll"]);
  });

  /** Mounts the menu with `blocks` set in the same task as the first connect, by `connect`, then drives it by keyboard. */
  async function mountSameTurn(connect: (editor: ReturnType<typeof createEditor>, surface: HTMLElement) => HTMLElement) {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const editor = createEditor({ blocks: [poll, quiet], doc: { blocks: [{ id: "p1", type: "paragraph", content: [] }] } });
    const root = document.createElement("div");
    const surface = document.createElement("div");
    surface.id = "surface";
    surface.tabIndex = 0;
    root.append(surface);
    document.body.append(root);
    const element = connect(editor, surface);
    await settle();
    surface.focus();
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
    const values = () => [...element.querySelectorAll("ui-trigger-menu-item"), ...document.querySelectorAll(".molat-slash-menu-content ui-trigger-menu-item")].map((item) => item.getAttribute("value"));
    const duplicateWarnings = () => warn.mock.calls.filter((call) => String(call[0]).includes("Two items")).length;
    return { editor, type, press, values, duplicateWarnings, restore: () => warn.mockRestore() };
  }

  async function expectKeyboardWorks(session: Awaited<ReturnType<typeof mountSameTurn>>) {
    const { editor, type, press, duplicateWarnings, restore } = session;
    try {
      await type("/head");
      await press("ArrowDown");
      await press("Enter");
      expect(editor.doc.blocks[0]).toMatchObject({ type: "heading", attrs: { level: 2 } });
      await type("/vote");
      await press("Enter");
      expect(editor.doc.blocks.map((block) => block.type)).toEqual(["heading", "poll"]);
      expect(duplicateWarnings()).toBe(0);
    } finally {
      restore();
    }
  }

  test("blocks set in the same turn the menu connects keep ArrowDown and Enter working", async () => {
    const session = await mountSameTurn((editor, surface) => {
      const element = document.createElement("molat-slash-menu");
      element.setAttribute("surface", "surface");
      surface.parentElement!.append(element);
      element.controller = editor;
      element.blocks = [poll, quiet];
      return element;
    });
    expect(new Set(session.values()).size).toBe(23);
    await expectKeyboardWorks(session);
  });

  test("blocks set before the element is defined keep ArrowDown and Enter working", async () => {
    const session = await mountSameTurn((editor, surface) => {
      const tag = "early-slash-menu";
      const element = document.createElement(tag) as MolatSlashMenu;
      Object.assign(element, { surface, controller: editor, blocks: [poll, quiet] });
      surface.parentElement!.append(element);
      customElements.define(tag, class extends MolatSlashMenu {});
      return element;
    });
    await expectKeyboardWorks(session);
  });

  test("setting blocks again replaces only the custom entries", async () => {
    const { menu, type, items } = await mountWithBlocks();
    const element = document.querySelector("molat-slash-menu")!;
    const builtIn = items()[0];
    element.blocks = [quiet];
    element.blocks = [poll, poll];
    await settle();
    expect(items()[0]).toBe(builtIn);
    expect(items().map((item) => item.getAttribute("value")).slice(-2)).toEqual(["math", "block:poll"]);
    await type("/");
    expect(menu.open).toBe(true);
  });

  test("choosing it removes /query and runs its command; one undo removes the block and brings /query back", async () => {
    const { editor, menu, type } = await mountWithBlocks();
    await type("/surv");
    expect(menu.api.choose("block:poll")).toBe(true);
    await settle();
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph", "poll"]);
    expect(editor.doc.blocks[1]!.attrs).toEqual({ question: "Lunch?" });
    expect(editor.doc.blocks[0]!.content).toEqual([]);
    editor.run("undo");
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "/surv" }]);
  });
});

describe("<molat-slash-menu> with an entry that asks for a value", () => {
  const note = defineBlock({
    type: "note",
    spec: { kind: "atom", attrs: { text: { default: "", validate: (value) => typeof value === "string" && value.length <= 200 } } },
    menu: { label: "Note", keywords: ["memo"], command: "insertNote", input: { name: "text", label: "Write a note" } },
    commands: {
      insertNote: (context, args) => {
        if (typeof args.text !== "string" || args.text === "nope") return fail("invalid_arguments", "insertNote: text must be text.");
        if (context.selection.kind !== "text") return fail("command_not_applicable", "insertNote needs a caret.");
        const place = findPlace(context.doc, context.selection.head.blockId)!;
        return ok({ ops: [{ type: "insert_block", parentId: place.parentId, index: place.index + 1, block: { id: context.createBlockId(), type: "note", attrs: { text: args.text } } }] });
      },
    },
  });

  async function mountAsking() {
    const editor = createEditor({ blocks: [note], doc: { blocks: [{ id: "p1", type: "paragraph", content: [] }] } });
    let focusCount = 0;
    const controller = Object.assign(Object.create(editor) as typeof editor, { focus: () => void focusCount++ });
    const root = await mount(`<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu>`, controller);
    const element = root.querySelector("molat-slash-menu")!;
    element.blocks = [note];
    root.querySelector<HTMLElement>("#surface")!.focus();
    const menu = root.querySelector("ui-trigger-menu") as TriggerMenu;
    const content = document.querySelector(".molat-slash-prompt-content") as HTMLElement;
    const input = content.querySelector("input")!;
    const error = content.querySelector(".molat-prompt-error") as HTMLElement;
    const submit = async (value: string) => {
      input.value = value;
      content.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await settle();
    };
    const choose = async () => {
      for (const char of "/memo") {
        editor.run("insertText", { text: char });
        await settle();
      }
      expect(menu.api.choose("block:note")).toBe(true);
      await settle();
    };
    return { editor, element, content, input, error, submit, choose, focusCount: () => focusCount };
  }

  test("choosing it asks for the value in a labelled field, before changing anything: /query goes with the value", async () => {
    const { editor, element, content, input, choose } = await mountAsking();
    await choose();
    expect(element.isAsking).toBe(true);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "/memo" }]);
    expect(input.placeholder).toBe("Write a note");
    expect(input.getAttribute("aria-label")).toBe("Write a note");
    expect(content.getAttribute("aria-label")).toBe("Note");
    expect(input.value).toBe("");
  });

  test("Enter removes /query and runs the command with the value as one undo step, then closes and returns to the editor", async () => {
    const { editor, element, submit, choose, focusCount } = await mountAsking();
    await choose();
    await submit("  Buy milk ");
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph", "note"]);
    expect(editor.doc.blocks[0]!.content).toEqual([]);
    expect(editor.doc.blocks[1]!.attrs).toEqual({ text: "Buy milk" });
    expect(element.isAsking).toBe(false);
    expect(focusCount()).toBe(1);
    editor.run("undo");
    expect(editor.doc.blocks).toEqual([{ id: "p1", type: "paragraph", content: [{ text: "/memo" }] }]);
  });

  test("Escape closes the field and leaves /query as typed", async () => {
    const { editor, element, content, choose } = await mountAsking();
    await choose();
    content.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(element.isAsking).toBe(false);
    expect(editor.doc.blocks).toEqual([{ id: "p1", type: "paragraph", content: [{ text: "/memo" }] }]);
  });

  test("/query changed while the field was open is left alone: only the command runs", async () => {
    const { editor, submit, choose } = await mountAsking();
    await choose();
    editor.apply({ ops: [{ type: "remove_inline", blockId: "p1", offset: 1, length: 2 }], actor: { kind: "user", id: "ben" }, addToHistory: false });
    await submit("Buy milk");
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph", "note"]);
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "/mo" }]);
  });

  test("a refused value stays in the field with a message, and changes nothing", async () => {
    const { editor, element, input, error, submit, choose } = await mountAsking();
    await choose();
    const before = editor.doc;
    await submit("nope");
    expect(editor.doc).toBe(before);
    expect(element.isAsking).toBe(true);
    expect(error.hidden).toBe(false);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(error.id);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(error.hidden).toBe(true);
    expect(input.hasAttribute("aria-invalid")).toBe(false);
  });

  test("a refused value is announced: the message is an alert, so a screen reader speaks it while focus stays in the field", async () => {
    const { input, error, submit, choose } = await mountAsking();
    await choose();
    await submit("nope");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe("That doesn't work here. Check what you entered and try again.");
    expect(document.activeElement).toBe(input);
  });

  test("opening the field moves focus into its input", async () => {
    const { input, choose } = await mountAsking();
    expect(document.activeElement).not.toBe(input);
    await choose();
    expect(document.activeElement).toBe(input);
  });

  test("a value the command can't use and a place it can't insert get different messages", async () => {
    const { editor, error, submit, choose } = await mountAsking();
    await choose();
    await submit("nope");
    expect(error.textContent).toBe("That doesn't work here. Check what you entered and try again.");
    // Someone edits the "/query" and the selection moves off text: the command runs on its own, and can't insert.
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 1, inlines: [{ text: "x" }] }], actor: editor.actor, selectionAfter: { kind: "blocks", blockIds: ["p1"] }, addToHistory: false });
    await submit("fine");
    expect(error.textContent).toBe("Couldn't insert that here.");
  });

  test("closes when its entry is no longer offered", async () => {
    const { element, choose } = await mountAsking();
    await choose();
    element.blocks = [];
    await settle();
    expect(element.isAsking).toBe(false);
  });

  test("an empty value closes the field without inserting", async () => {
    const { editor, element, submit, choose } = await mountAsking();
    await choose();
    await submit("   ");
    expect(element.isAsking).toBe(false);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
  });

  test("Escape closes it and returns to the editor", async () => {
    const { element, choose, focusCount } = await mountAsking();
    await choose();
    (element.querySelector("ui-popover") as HTMLElement & { api: { setOpen(open: boolean, options: { reason: string }): boolean } }).api.setOpen(false, {
      reason: "escape-key",
    });
    await settle();
    expect(element.isAsking).toBe(false);
    expect(focusCount()).toBe(1);
  });

  test("the entry isn't disabled for lack of its value", async () => {
    const { choose, element } = await mountAsking();
    await choose();
    const item = element.querySelector<HTMLElement>('ui-trigger-menu-item[value="block:note"]') ?? document.querySelector<HTMLElement>('ui-trigger-menu-item[value="block:note"]')!;
    expect(item.hasAttribute("disabled")).toBe(false);
  });
});

describe("<molat-slash-menu> asking for a URL", () => {
  const bookmark = defineBlock({
    type: "bookmark",
    spec: { kind: "atom", attrs: { url: { default: "", validate: (value) => typeof value === "string" && value.length <= 200 } } },
    menu: { label: "Bookmark", command: "insertBookmark", input: { name: "url", label: "Paste a link" } },
    commands: {
      insertBookmark: (context, args) => {
        if (typeof args.url !== "string" || !args.url.startsWith("https://")) return fail("invalid_arguments", "insertBookmark: url must be https.");
        if (context.selection.kind !== "text") return fail("command_not_applicable", "insertBookmark needs a caret.");
        const place = findPlace(context.doc, context.selection.head.blockId)!;
        return ok({ ops: [{ type: "insert_block", parentId: place.parentId, index: place.index + 1, block: { id: context.createBlockId(), type: "bookmark", attrs: { url: args.url } } }] });
      },
    },
  });

  test("adds https:// to an address typed without it, and uses a URL keyboard", async () => {
    const editor = createEditor({ blocks: [bookmark], doc: { blocks: [{ id: "p1", type: "paragraph", content: [] }] } });
    const root = await mount(`<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu>`, editor);
    root.querySelector("molat-slash-menu")!.blocks = [bookmark];
    root.querySelector<HTMLElement>("#surface")!.focus();
    const menu = root.querySelector("ui-trigger-menu") as TriggerMenu;
    for (const char of "/book") {
      editor.run("insertText", { text: char });
      await settle();
    }
    expect(menu.api.choose("block:bookmark")).toBe(true);
    await settle();
    const content = document.querySelector(".molat-slash-prompt-content") as HTMLElement;
    const input = content.querySelector("input")!;
    expect(input.inputMode).toBe("url");
    input.value = "youtu.be/abc";
    content.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    expect(editor.doc.blocks[1]!.attrs).toEqual({ url: "https://youtu.be/abc" });
  });

  /** A bookmark whose command takes any url, so only the menu stands between a refused address and the doc. */
  async function mountLenientBookmark(spec: { name: string; label: string; isAddress?: boolean } = { name: "url", label: "Paste a link" }) {
    const received: unknown[] = [];
    const lenient = defineBlock({
      type: "bookmark",
      spec: { kind: "atom", attrs: { url: { default: "", validate: (value) => typeof value === "string" && value.length <= 200 } } },
      menu: { label: "Bookmark", command: "insertBookmark", input: spec },
      commands: {
        insertBookmark: (context, args) => {
          received.push(args[spec.name]);
          if (context.selection.kind !== "text") return fail("command_not_applicable", "insertBookmark needs a caret.");
          const place = findPlace(context.doc, context.selection.head.blockId)!;
          return ok({ ops: [{ type: "insert_block", parentId: place.parentId, index: place.index + 1, block: { id: context.createBlockId(), type: "bookmark", attrs: { url: String(args[spec.name]) } } }] });
        },
      },
    });
    const editor = createEditor({ blocks: [lenient], doc: { blocks: [{ id: "p1", type: "paragraph", content: [] }] } });
    const root = await mount(`<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu>`, editor);
    const element = root.querySelector("molat-slash-menu")!;
    element.blocks = [lenient];
    root.querySelector<HTMLElement>("#surface")!.focus();
    const menu = root.querySelector("ui-trigger-menu") as TriggerMenu;
    for (const char of "/book") {
      editor.run("insertText", { text: char });
      await settle();
    }
    expect(menu.api.choose("block:bookmark")).toBe(true);
    await settle();
    const content = document.querySelector(".molat-slash-prompt-content") as HTMLElement;
    const input = content.querySelector("input")!;
    const error = content.querySelector(".molat-prompt-error") as HTMLElement;
    const submit = async (value: string) => {
      input.value = value;
      content.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await settle();
    };
    return { editor, element, input, error, received, submit };
  }

  test.each(["javascript:alert(1)", "javascript&#58;alert(1)", "ftp://example.com/file", "/&#47;example.com"])("a refused address %j shows the field's error and runs no command", async (typed) => {
    const { editor, element, input, error, received, submit } = await mountLenientBookmark();
    await submit(typed);
    expect(received).toEqual([]);
    expect(editor.doc.blocks).toHaveLength(1);
    expect(element.isAsking).toBe(true);
    expect(error.hidden).toBe(false);
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });

  test("an input marked isAddress gets the link rules whatever its name", async () => {
    const { editor, element, input, received, submit } = await mountLenientBookmark({ name: "href", label: "Paste a link", isAddress: true });
    expect(input.inputMode).toBe("url");
    await submit("javascript:alert(1)");
    expect(received).toEqual([]);
    expect(element.isAsking).toBe(true);
    await submit("youtu.be/abc");
    expect(received).toEqual(["https://youtu.be/abc"]);
    expect(editor.doc.blocks[1]!.attrs).toEqual({ url: "https://youtu.be/abc" });
  });

  test("an input with another name and no isAddress mark takes the text as typed", async () => {
    const { received, submit } = await mountLenientBookmark({ name: "title", label: "Title" });
    await submit("youtu.be/abc");
    expect(received).toEqual(["youtu.be/abc"]);
  });

  test("an address with a name before its host says what to take out and runs no command", async () => {
    const { error, received, submit } = await mountLenientBookmark();
    await submit("//example.com@other.example/a");
    expect(received).toEqual([]);
    expect(error.textContent).toBe(nameBeforeHostMessage);
  });

  test("a protocol-relative address gets https:", async () => {
    const { editor, received, submit } = await mountLenientBookmark();
    await submit("//example.com/a");
    expect(received).toEqual(["https://example.com/a"]);
    expect(editor.doc.blocks[1]!.attrs).toEqual({ url: "https://example.com/a" });
  });
});

describe("<molat-slash-menu> Divider and Image, with the engine", () => {
  async function mountWithEngine(text: string) {
    const editor = createEditor({ doc: { blocks: [{ id: "p1", type: "paragraph", content: text ? [{ text }] : [] }] }, selection: caret("p1", text.length) });
    const controller = Object.assign(Object.create(editor) as typeof editor, { focus: () => {} });
    const root = await mount(`<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu>`, controller);
    root.querySelector<HTMLElement>("#surface")!.focus();
    const menu = root.querySelector("ui-trigger-menu") as TriggerMenu;
    const content = document.querySelector(".molat-slash-prompt-content") as HTMLElement;
    const input = content.querySelector("input")!;
    const error = content.querySelector(".molat-prompt-error") as HTMLElement;
    const element = root.querySelector("molat-slash-menu")!;
    const type = async (typed: string) => {
      for (const char of typed) {
        editor.run("insertText", { text: char });
        await settle();
      }
    };
    const submit = async (value: string) => {
      input.value = value;
      content.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await settle();
    };
    const item = (value: string) => document.querySelector<HTMLElement>(`.molat-slash-menu-content ui-trigger-menu-item[value="${value}"]`)!;
    return { editor, element, menu, input, error, type, submit, item };
  }

  test("Divider is enabled and goes in after the block, with the caret in a new paragraph after it", async () => {
    const { editor, menu, type, item } = await mountWithEngine("Plan");
    await type(" /div");
    expect(item("horizontal_rule").hasAttribute("disabled")).toBe(false);
    expect(menu.api.choose("horizontal_rule")).toBe(true);
    await settle();
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph", "horizontal_rule", "paragraph"]);
    expect(blockText(editor.doc.blocks[0])).toBe("Plan ");
    expect(editor.selection).toEqual(caret(editor.doc.blocks[2]!.id, 0));
  });

  test("Divider chosen in an empty paragraph takes its place", async () => {
    const { editor, menu, type } = await mountWithEngine("");
    await type("/");
    expect(menu.api.choose("horizontal_rule")).toBe(true);
    await settle();
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["horizontal_rule", "paragraph"]);
  });

  test("Image is enabled, asks for its link, and inserts an image with it", async () => {
    const { editor, element, menu, input, type, submit, item } = await mountWithEngine("");
    await type("/img");
    expect(item("image").hasAttribute("disabled")).toBe(false);
    expect(menu.api.choose("image")).toBe(true);
    await settle();
    expect(element.isAsking).toBe(true);
    expect(input.getAttribute("aria-label")).toBe("Paste an image link");
    expect(input.inputMode).toBe("url");
    await submit("example.com/cat.png");
    expect(element.isAsking).toBe(false);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["image", "paragraph"]);
    expect(editor.doc.blocks[0]!.attrs).toMatchObject({ src: "https://example.com/cat.png" });
  });

  test("Image removes the typed \"/img\" with the insert, so one undo brings both back; a refused link leaves it", async () => {
    const { editor, menu, type, submit } = await mountWithEngine("Plan");
    await type(" /img");
    expect(menu.api.choose("image")).toBe(true);
    await settle();
    expect(blockText(editor.doc.blocks[0])).toBe("Plan /img");
    await submit("javascript&#58;alert(1)");
    expect(blockText(editor.doc.blocks[0])).toBe("Plan /img");
    await submit("example.com/cat.png");
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph", "image", "paragraph"]);
    expect(blockText(editor.doc.blocks[0])).toBe("Plan ");
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
    expect(blockText(editor.doc.blocks[0])).toBe("Plan /img");
  });

  test.each([
    ["images/cat.png", "images/cat.png"],
    ["cat.png", "cat.png"],
    ["cat@2x.png", "cat@2x.png"],
    ["images/cat@2x@3.png", "images/cat@2x@3.png"],
    ["example.com/@ada/cat.png?by=ada@example.com", "https://example.com/@ada/cat.png?by=ada@example.com"],
    ["/media/cat.png", "/media/cat.png"],
    ["localhost:3000/cat.png", "https://localhost:3000/cat.png"],
    ["//example.com/x.png", "https://example.com/x.png"],
    ["\\\\example.com/x.png", "https://example.com/x.png"],
    ["data:image/png;base64,AAAA", "data:image/png;base64,AAAA"],
  ])("Image keeps a path relative and adds https:// only before a host: %s", async (typed, src) => {
    const { editor, menu, type, submit } = await mountWithEngine("");
    await type("/img");
    expect(menu.api.choose("image")).toBe(true);
    await settle();
    await submit(typed);
    expect(editor.doc.blocks[0]!.attrs).toMatchObject({ src });
  });

  test.each(["javascript:alert(1)", "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "mailto:ann@example.com", "example.com/my cat.png", "javascript&#58;x y", "cat\u0007.png", "javascript&#58;alert(1)", "data&#58;image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "&#106;avascript:alert(1)", "//:80/x.png", "//&#47;x.com/x.png"])("Image refuses the source %j: the field stays open with a message and nothing is inserted", async (src) => {
    const { editor, element, menu, error, type, submit } = await mountWithEngine("");
    await type("/img");
    expect(menu.api.choose("image")).toBe(true);
    await settle();
    const before = editor.doc;
    await submit(src);
    expect(editor.doc).toBe(before);
    expect(element.isAsking).toBe(true);
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe("Enter an image link, like example.com/cat.png.");
  });

  test.each([
    ["//example.com@other.example/x.png", nameBeforeHostMessage],
    ["/\\ada@example.com/x.png", nameBeforeHostMessage],
    ["\\\\ada@example.com/x.png", nameBeforeHostMessage],
    ["https://ada@example.com/x.png", nameBeforeHostMessage],
    ["https://ada:secret@example.com/x.png", nameBeforeHostMessage],
    ["https://ada&commat;example.com/x.png", nameBeforeHostMessage],
  ])("Image refuses %j and says why", async (src, message) => {
    const { editor, element, menu, error, type, submit } = await mountWithEngine("");
    await type("/img");
    expect(menu.api.choose("image")).toBe(true);
    await settle();
    const before = editor.doc;
    await submit(src);
    expect(editor.doc).toBe(before);
    expect(element.isAsking).toBe(true);
    expect(error.textContent).toBe(message);
  });

  test.each([
    ["web", "https://example.com/", ".png"],
    ["data:", "data:image/png;base64,", ""],
  ])("Image takes a %s address up to the length a link can have, and says when one is longer", async (_kind, start, end) => {
    const { editor, menu, error, type, submit } = await mountWithEngine("");
    await type("/img");
    expect(menu.api.choose("image")).toBe(true);
    await settle();
    const before = editor.doc;
    const longest = start + "A".repeat(16_384 - start.length - end.length) + end;
    await submit(`${start}A${longest.slice(start.length)}`);
    expect(editor.doc).toBe(before);
    expect(error.textContent).toBe(tooLongMessage);
    await submit(longest);
    expect(editor.doc.blocks[0]!.attrs).toMatchObject({ src: longest });
  });

  test("a custom block's input named src gets no https://: only the built-in Image's source is an address", async () => {
    const received: unknown[] = [];
    const figure = defineBlock({
      type: "figure",
      spec: { kind: "atom", attrs: { src: { default: "", validate: (value) => typeof value === "string" } } },
      menu: { label: "Figure", keywords: ["figure"], command: "insertFigure", input: { name: "src", label: "Figure file" } },
      commands: {
        insertFigure: (context, args) => {
          received.push(args);
          if (context.selection.kind !== "text") return fail("command_not_applicable", "insertFigure needs a caret.");
          const place = findPlace(context.doc, context.selection.head.blockId)!;
          return ok({ ops: [{ type: "insert_block", parentId: place.parentId, index: place.index + 1, block: { id: context.createBlockId(), type: "figure", attrs: { src: String(args.src) } } }] });
        },
      },
    });
    const editor = createEditor({ blocks: [figure], doc: { blocks: [{ id: "p1", type: "paragraph", content: [] }] } });
    const controller = Object.assign(Object.create(editor) as typeof editor, { focus: () => {} });
    const root = await mount(`<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu>`, controller);
    root.querySelector("molat-slash-menu")!.blocks = [figure];
    root.querySelector<HTMLElement>("#surface")!.focus();
    for (const char of "/figure") {
      editor.run("insertText", { text: char });
      await settle();
    }
    expect((root.querySelector("ui-trigger-menu") as TriggerMenu).api.choose("block:figure")).toBe(true);
    await settle();
    const content = document.querySelector(".molat-slash-prompt-content") as HTMLElement;
    const input = content.querySelector("input")!;
    expect(input.inputMode).toBe("text");
    input.value = "example.com/cat.png";
    content.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    expect(received).toEqual([{ src: "example.com/cat.png" }]);
  });
});
