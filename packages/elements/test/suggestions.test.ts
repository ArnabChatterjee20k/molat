// @vitest-environment happy-dom
// The suggest-mode toggle, the suggestion card and the suggestions panel, on the real engine.
import { findSuggestions, isTextRun, type Actor, type Block, type Doc, type Mark } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import type { MolatEditor, MolatSuggestionCard, MolatSuggestionsPanel } from "../src/index.ts";
import { suggestionAtCaret } from "../src/suggestion-reading.ts";
import { button, cleanup, isPressed, mount, settle } from "./dom.ts";
import { caret, createTestEditor, type TestEditor } from "./editor.ts";

afterEach(async () => {
  delete (window as unknown as { EditContext?: unknown }).EditContext;
  await cleanup();
});

const ada: Actor = { kind: "user", id: "ada" };
const writer: Actor = { kind: "agent", id: "writer", model: "m1" };

const insertion = (suggestion: string, author: Actor): Mark => ({ type: "insertion", attrs: { suggestion, author: { ...author } } });
const deletion = (suggestion: string, author: Actor): Mark => ({ type: "deletion", attrs: { suggestion, author: { ...author } } });

/**
 * p1: "Hello " + struck "world" + inserted "planet" + "!"   (s1, by Ada: a replacement)
 * p2: "Second " + inserted "block" (s2, by the writer) + " and " + struck "x" (s3, by Ada)
 */
function suggestionDoc(): Doc {
  const p1: Block = {
    id: "p1",
    type: "paragraph",
    content: [{ text: "Hello " }, { text: "world", marks: [deletion("s1", ada)] }, { text: "planet", marks: [insertion("s1", ada)] }, { text: "!" }],
  };
  const p2: Block = {
    id: "p2",
    type: "paragraph",
    content: [{ text: "Second " }, { text: "block", marks: [insertion("s2", writer)] }, { text: " and " }, { text: "x", marks: [deletion("s3", ada)] }],
  };
  return { blocks: [p1, p2] };
}

function setup(offset = 0, blockId = "p1"): TestEditor {
  return createTestEditor({ doc: suggestionDoc(), selection: caret(blockId, offset) });
}

function textOf(controller: TestEditor, blockId: string): string {
  const block = controller.doc.blocks.find((candidate) => candidate.id === blockId)!;
  return (block.content ?? []).map((inline) => (isTextRun(inline) ? inline.text : "?")).join("");
}

function card(): HTMLElement {
  return document.querySelector(".molat-suggestion-card-content") as HTMLElement;
}

function popoverOf(root: HTMLElement): HTMLElement & { open: boolean } {
  return root.querySelector("molat-suggestion-card ui-popover") as HTMLElement & { open: boolean };
}

function cardButton(action: string): HTMLButtonElement {
  return card().querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)!;
}

/** Lets an async details lookup finish and the card draw them. */
async function lookupDone(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await settle();
}

describe("the names of authors", () => {
  const withNames = async (names: Map<string, string>) => {
    const controller = setup(8);
    const root = await mount(`<molat-editor></molat-editor><molat-suggestion-card></molat-suggestion-card><molat-suggestions-panel></molat-suggestions-panel>`, controller);
    const editor = root.querySelector<MolatEditor>("molat-editor")!;
    editor.authorNames = (author) => names.get(author.id);
    editor.controller = controller;
    await settle();
    const inPanel = () => [...root.querySelectorAll(".molat-suggestions-author-name")].map((name) => name.textContent);
    const inCard = () => card().querySelector(".molat-suggestion-author")!.textContent;
    const inText = () => editor.querySelector("ins")!.getAttribute("aria-description");
    return { controller, root, editor, inPanel, inCard, inText };
  };

  test("the text, the card and the panel show the names the editor is given, and the id of someone it has no name for", async () => {
    const { root, inPanel, inCard, inText } = await withNames(new Map([["ada", "Ada Lovelace"]]));
    expect(inPanel()).toEqual(["Ada Lovelace (2)", "writer (m1) (1)"]);
    expect(button(root, "Accept all from Ada Lovelace")).not.toBeNull();
    expect(inCard()).toBe("Suggested by Ada Lovelace");
    expect(inText()).toBe("Suggested insertion by Ada Lovelace");
  });

  test("setting the same lookup again shows names that arrived since, and keeps the focus in the panel", async () => {
    const names = new Map<string, string>();
    const { root, editor, inPanel, inCard, inText } = await withNames(names);
    expect(inCard()).toBe("Suggested by ada");
    const accept = () => root.querySelector<HTMLElement>('[data-author] [data-action="accept-author"]')!;
    names.set("ada", "Ada Lovelace");
    editor.authorNames = editor.authorNames;
    expect(inCard()).toBe("Suggested by Ada Lovelace");
    expect(inText()).toBe("Suggested insertion by Ada Lovelace");

    accept().focus();
    names.set("writer", "Writer");
    editor.authorNames = editor.authorNames;
    await settle();
    expect(inPanel()).toEqual(["Ada Lovelace (2)", "Writer (m1) (1)"]);
    expect(document.activeElement).toBe(accept());

    editor.authorNames = null;
    expect(inPanel()).toEqual(["ada (2)", "writer (m1) (1)"]);
  });

  test("two people with the same name stay two rows", async () => {
    const { inPanel } = await withNames(new Map([["ada", "Sam"], ["writer", "Sam"]]));
    expect(inPanel()).toEqual(["Sam (2)", "Sam (m1) (1)"]);
  });
});

describe("the suggest-mode toggle", () => {
  test("shows whether suggestion mode is on, and runs setSuggesting when pressed", async () => {
    const controller = setup();
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const toggle = button(root, "Suggest changes");
    expect(isPressed(toggle)).toBe(false);

    toggle.click();
    await settle();
    expect(controller.runs).toEqual([{ command: "setSuggesting", args: { on: true } }]);
    expect(controller.isActive("suggesting")).toBe(true);
    expect(isPressed(button(root, "Suggest changes"))).toBe(true);

    button(root, "Suggest changes").click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "setSuggesting", args: { on: false } });
    expect(isPressed(button(root, "Suggest changes"))).toBe(false);
  });

  test("follows the mode when something else turns it on", async () => {
    const controller = setup();
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    controller.run("setSuggesting", { on: true });
    await settle();
    expect(isPressed(button(root, "Suggest changes"))).toBe(true);
  });

  test("Mod+Alt+S in the text box turns the mode on and off", async () => {
    const element = document.createElement("molat-editor") as MolatEditor;
    document.body.append(element);
    const controller = setup();
    element.controller = controller;
    await settle();
    const surface = element.view!.dom;
    const press = () => {
      const event = new KeyboardEvent("keydown", { key: "ß", code: "KeyS", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
      surface.dispatchEvent(event);
      return event;
    };
    expect(press().defaultPrevented).toBe(true);
    expect(controller.isActive("suggesting")).toBe(true);
    press();
    expect(controller.isActive("suggesting")).toBe(false);
  });
});

describe("<molat-suggestion-card>", () => {
  test("opens over the suggestion the caret is in, and shows its author and change", async () => {
    const controller = setup(8); // inside the struck "world"
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    await settle();
    const popover = popoverOf(root);
    expect(popover.open).toBe(true);
    expect(card().textContent).toContain("ada");
    expect(card().querySelector("del")!.textContent).toBe("world");
    expect(card().querySelector("ins")!.textContent).toBe("planet");
    expect(cardButton("accept")).toBeTruthy();
    expect(cardButton("reject")).toBeTruthy();
  });

  test("closes when the caret leaves, and follows it to another suggestion", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    const element = root.querySelector("molat-suggestion-card") as MolatSuggestionCard;
    await settle();
    expect(element.suggestion).toBe("s1");

    controller.select(caret("p1", 2));
    await settle();
    expect(popoverOf(root).open).toBe(false);

    controller.select(caret("p2", 9)); // inside the inserted "block"
    await settle();
    expect(element.suggestion).toBe("s2");
    expect(card().textContent).toContain("writer (m1)");
  });

  test("stays closed over a range selection, which belongs to the bubble menu", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    controller.select({ kind: "text", anchor: { blockId: "p1", offset: 7 }, head: { blockId: "p1", offset: 9 } });
    await settle();
    expect(popoverOf(root).open).toBe(false);
  });

  test("never takes focus from the text", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    await settle();
    expect(popoverOf(root).open).toBe(true);
    expect(card().getAttribute("initial-focus")).toBe("none");
    expect(card().contains(document.activeElement)).toBe(false);
    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    cardButton("accept").dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);
  });

  test("shows the reason, the skill and the alternatives from the details", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    const element = root.querySelector("molat-suggestion-card") as MolatSuggestionCard;
    const asked: string[] = [];
    element.details = async (id) => {
      asked.push(id);
      return id === "s1" ? { reason: "Planet is the word the rest of the page uses.", alternatives: ["globe", "earth"], skill: "tighten" } : null;
    };
    await lookupDone();
    expect(asked).toEqual(["s1"]);
    expect(card().querySelector(".molat-suggestion-reason")!.textContent).toBe("Planet is the word the rest of the page uses.");
    expect(card().textContent).toContain("tighten");
    expect([...card().querySelectorAll("[data-alternative]")].map((alternative) => alternative.textContent)).toEqual(["globe", "earth"]);
  });

  test("shows the kind as a label, as text whatever is in it, and no label when there is none", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    const element = root.querySelector("molat-suggestion-card") as MolatSuggestionCard;
    const shown = async (kind: unknown) => {
      element.details = async () => ({ kind, reason: "Because." }) as never;
      await lookupDone();
      expect(card().querySelector(".molat-suggestion-reason")!.textContent).toBe("Because.");
      return card().querySelector(".molat-suggestion-kind")?.textContent ?? null;
    };
    expect(await shown("Grammar")).toBe("Grammar");
    expect(await shown("<img src=x onerror=alert(1)>")).toBe("<img src=x onerror=alert(1)>");
    expect(card().querySelector("img")).toBeNull();
    expect(await shown("two\n lines")).toBe("two lines");
    expect(await shown("k".repeat(300_000))).toBe(`${"k".repeat(63)}…`);
    for (const kind of [undefined, null, "", " \n ", 7, ["Grammar"], {}]) expect(await shown(kind), JSON.stringify(kind)).toBeNull();
  });

  test("shows no reason or alternatives for a suggestion without details, and keeps working when the lookup fails", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    (root.querySelector("molat-suggestion-card") as MolatSuggestionCard).details = async () => {
      throw new Error("offline");
    };
    await lookupDone();
    expect(card().querySelector(".molat-suggestion-reason")).toBeNull();
    expect(card().querySelector("[data-alternative]")).toBeNull();
    expect(cardButton("accept")).toBeTruthy();
  });

  test("a failed lookup is asked again after a while, not on every change and not never", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      let asked = 0;
      (root.querySelector("molat-suggestion-card") as MolatSuggestionCard).details = async () => {
        asked++;
        if (asked === 1) throw new Error("offline");
        return { reason: "Back online." };
      };
      await lookupDone();
      expect(asked).toBe(1);
      expect(card().querySelector(".molat-suggestion-reason")).toBeNull();

      // The caret moves within the suggestion: too soon to ask again.
      controller.apply({ ops: [], actor: controller.actor, selectionAfter: caret("p1", 9), addToHistory: false });
      await lookupDone();
      expect(asked).toBe(1);

      now += 60_000;
      controller.apply({ ops: [], actor: controller.actor, selectionAfter: caret("p1", 10), addToHistory: false });
      await lookupDone();
      expect(asked).toBe(2);
      expect(card().querySelector(".molat-suggestion-reason")!.textContent).toBe("Back online.");
    } finally {
      clock.mockRestore();
    }
  });

  test("shows only the parts of a lookup's answer that have the right shape", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    (root.querySelector("molat-suggestion-card") as MolatSuggestionCard).details = async () =>
      ({ reason: 42, skill: ["tighten"], alternatives: ["globe", 7, { text: "x" }, "earth"] }) as never;
    await lookupDone();
    expect(card().querySelector(".molat-suggestion-reason")).toBeNull();
    expect(card().querySelector(".molat-suggestion-author")!.textContent).toBe("Suggested by ada");
    expect([...card().querySelectorAll("[data-alternative]")].map((alternative) => [alternative.getAttribute("data-alternative"), alternative.textContent])).toEqual([
      ["0", "globe"],
      ["3", "earth"],
    ]);
    card().querySelector<HTMLButtonElement>('[data-alternative="3"]')!.click();
    await settle();
    expect(textOf(controller, "p1")).toBe("Hello earth!");
  });

  test("an answer that isn't an object shows as no details", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    (root.querySelector("molat-suggestion-card") as MolatSuggestionCard).details = async () => "not details" as never;
    await lookupDone();
    expect(card().querySelector(".molat-suggestion-reason")).toBeNull();
    expect(cardButton("accept")).toBeTruthy();
  });

  test("Accept keeps the suggested text and Reject keeps the original", async () => {
    const controller = setup(8);
    await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    await settle();
    cardButton("accept").click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "acceptSuggestion", args: { suggestion: "s1" } });
    expect(textOf(controller, "p1")).toBe("Hello planet!");
  });

  test("Reject puts back the original text", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    await settle();
    cardButton("reject").click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "rejectSuggestion", args: { suggestion: "s1" } });
    expect(textOf(controller, "p1")).toBe("Hello world!");
    expect(popoverOf(root).open).toBe(false);
  });

  test("picking an alternative replaces the inserted text and accepts, in one undo step", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    (root.querySelector("molat-suggestion-card") as MolatSuggestionCard).details = async () => ({ alternatives: ["globe", "earth"] });
    await lookupDone();
    card().querySelector<HTMLButtonElement>('[data-alternative="1"]')!.click();
    await settle();
    expect(textOf(controller, "p1")).toBe("Hello earth!");
    expect(findSuggestions(controller.doc).map((suggestion) => suggestion.id)).toEqual(["s2", "s3"]);

    expect(controller.run("undo").ok).toBe(true);
    expect(textOf(controller, "p1")).toBe("Hello worldplanet!");
    expect(findSuggestions(controller.doc).map((suggestion) => suggestion.id)).toEqual(["s1", "s2", "s3"]);
  });

  test("picking an alternative with suggestion mode on swaps the wording and accepts, not a new suggestion", async () => {
    const controller = setup(8);
    expect(controller.run("setSuggesting", { on: true }).ok).toBe(true);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    (root.querySelector("molat-suggestion-card") as MolatSuggestionCard).details = async () => ({ alternatives: ["globe", "earth"] });
    await lookupDone();
    card().querySelector<HTMLButtonElement>('[data-alternative="0"]')!.click();
    await settle();
    expect(textOf(controller, "p1")).toBe("Hello globe!");
    expect(findSuggestions(controller.doc).map((suggestion) => suggestion.id)).toEqual(["s2", "s3"]);
    expect(controller.isActive("suggesting")).toBe(true);

    expect(controller.run("undo").ok).toBe(true);
    expect(textOf(controller, "p1")).toBe("Hello worldplanet!");
    expect(findSuggestions(controller.doc).map((suggestion) => suggestion.id)).toEqual(["s1", "s2", "s3"]);
  });

  test("opens when the pointer is over a suggestion, and animates in", async () => {
    const controller = setup(0);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    await settle();
    expect(popoverOf(root).open).toBe(false);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    const inserted = document.createElement("ins");
    inserted.setAttribute("data-suggestion", "s2");
    document.body.append(inserted);
    inserted.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    await settle();
    expect(popoverOf(root).open).toBe(true);
    expect((root.querySelector("molat-suggestion-card") as MolatSuggestionCard).suggestion).toBe("s2");
    expect(card().hasAttribute("data-molat-instant")).toBe(false);
  });

  test("skips the entrance animation when the caret got there with the keyboard", async () => {
    const controller = setup(0);
    await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    controller.select(caret("p1", 8));
    await settle();
    expect(card().hasAttribute("data-molat-instant")).toBe(true);
  });
});

describe("accepting and rejecting from the keyboard", () => {
  async function inTextBox(offset: number, blockId = "p1") {
    const element = document.createElement("molat-editor") as MolatEditor;
    document.body.append(element);
    const controller = setup(offset, blockId);
    element.controller = controller;
    await settle();
    const surface = element.view!.dom;
    const press = (code: string, key: string) => {
      const event = new KeyboardEvent("keydown", { key, code, ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
      surface.dispatchEvent(event);
      return event;
    };
    return { controller, press };
  }

  test("Mod+Alt+Enter accepts the suggestion at the caret", async () => {
    const { controller, press } = await inTextBox(8);
    expect(press("Enter", "Enter").defaultPrevented).toBe(true);
    expect(controller.runs.at(-1)).toEqual({ command: "acceptSuggestion", args: { suggestion: "s1" } });
    expect(textOf(controller, "p1")).toBe("Hello planet!");
  });

  test("Mod+Alt+Backspace rejects it", async () => {
    const { controller, press } = await inTextBox(8);
    expect(press("Backspace", "Backspace").defaultPrevented).toBe(true);
    expect(controller.runs.at(-1)).toEqual({ command: "rejectSuggestion", args: { suggestion: "s1" } });
    expect(textOf(controller, "p1")).toBe("Hello world!");
  });

  test("Alt+F10 moves focus to the card's Accept button, and Escape there gives the text focus back", async () => {
    const element = document.createElement("molat-editor") as MolatEditor;
    document.body.append(element);
    const cardElement = document.createElement("molat-suggestion-card") as MolatSuggestionCard;
    document.body.append(cardElement);
    const controller = setup(8);
    element.controller = cardElement.controller = controller;
    await settle();
    expect(cardElement.suggestion).toBe("s1");
    const surface = element.view!.dom;
    const event = new KeyboardEvent("keydown", { key: "F10", altKey: true, bubbles: true, cancelable: true });
    surface.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(cardButton("accept"));

    cardButton("accept").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(surface.contains(document.activeElement)).toBe(true);
  });

  test("the focus stays on the card's button when the author's name arrives", async () => {
    const element = document.createElement("molat-editor") as MolatEditor;
    const cardElement = document.createElement("molat-suggestion-card") as MolatSuggestionCard;
    document.body.append(element, cardElement);
    element.controller = cardElement.controller = setup(8);
    await settle();
    element.view!.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", altKey: true, bubbles: true, cancelable: true }));
    cardButton("reject").focus();
    element.authorNames = (author) => (author.id === "ada" ? "Ada Lovelace" : null);
    expect(card().textContent).toContain("Ada Lovelace");
    expect(document.activeElement).toBe(cardButton("reject"));
  });

  test("the caret the page shows counts, even before the model has caught up with a click", async () => {
    const element = document.createElement("molat-editor") as MolatEditor;
    document.body.append(element);
    const controller = setup(2);
    element.controller = controller;
    await settle();
    const surface = element.view!.dom;
    // A click put the caret inside "planet"; selectionchange hasn't arrived yet.
    const planet = surface.querySelector('ins[data-suggestion="s1"]')!.firstChild!;
    document.getSelection()!.collapse(planet, 2);
    const event = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
    surface.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(controller.runs.at(-1)).toEqual({ command: "acceptSuggestion", args: { suggestion: "s1" } });
    expect(textOf(controller, "p1")).toBe("Hello planet!");
    // The caret stays where the click put it ("pl|anet", offset 13 before "world" went), not where it was before the click (#649).
    expect(controller.selection).toEqual(caret("p1", 8));
  });

  test("with the caret in no suggestion, the keys do nothing: no split, no deletion, nothing run", async () => {
    const { controller, press } = await inTextBox(2);
    const before = controller.doc;
    const ran = controller.runs.length;
    expect(press("Enter", "Enter").defaultPrevented).toBe(true);
    expect(press("Backspace", "Backspace").defaultPrevented).toBe(true);
    expect(controller.runs.slice(ran)).toEqual([]);
    expect(controller.doc).toBe(before);
  });
});

describe("<molat-suggestions-panel>", () => {
  test("lists suggestions in document order, grouped by block with counts", async () => {
    const controller = setup();
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    expect(root.querySelector(".molat-suggestions-title")!.textContent).toBe("Suggestions (3)");
    const blocks = [...root.querySelectorAll<HTMLElement>(".molat-suggestions-block")];
    expect(blocks.map((block) => block.getAttribute("data-block"))).toEqual(["p1", "p2"]);
    expect(blocks.map((block) => block.querySelector(".molat-suggestions-count")!.textContent)).toEqual(["1", "2"]);
    expect([...root.querySelectorAll("[data-suggestion]")].map((item) => item.getAttribute("data-suggestion"))).toEqual(["s1", "s2", "s3"]);
    expect([...root.querySelectorAll(".molat-suggestions-author-name")].map((name) => name.textContent)).toEqual(["ada (2)", "writer (m1) (1)"]);
  });

  test("follows the document as suggestions are resolved", async () => {
    const controller = setup();
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    controller.run("rejectSuggestion", { suggestion: "s2" });
    await settle();
    expect(root.querySelector(".molat-suggestions-title")!.textContent).toBe("Suggestions (2)");
    controller.run("acceptSuggestions", { suggestions: ["s1", "s3"] });
    await settle();
    expect(root.querySelector(".molat-suggestions-title")!.textContent).toBe("Suggestions (0)");
    expect(root.querySelector(".molat-suggestions-empty")).not.toBeNull();
    expect(root.querySelector('[data-action="accept-all"]')).toBeNull();
  });

  test("an edit someone else makes keeps the keyboard's focus on the same button, and an edit that changes nothing shown leaves the rows alone", async () => {
    const controller = setup();
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    const acceptS3 = () => root.querySelector<HTMLButtonElement>('[data-suggestion="s3"] button[data-action="accept"]')!;
    acceptS3().focus();
    expect(document.activeElement).toBe(acceptS3());

    // Text typed in the first block changes its heading: the list is drawn again, and focus follows.
    controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "Oh! " }] }], actor: { kind: "user", id: "ben" }, addToHistory: false });
    await settle();
    expect(root.querySelector('[data-block="p1"] .molat-suggestions-block-heading')!.textContent).toContain("Oh! Hello");
    expect(document.activeElement).toBe(acceptS3());

    // A new document with nothing the panel shows changed (the block became a heading): the same elements stay.
    const row = root.querySelector('[data-suggestion="s1"]');
    expect(controller.apply({ ops: [{ type: "set_block", blockId: "p2", blockType: "heading", attrs: { level: 2 } }], actor: { kind: "user", id: "ben" }, addToHistory: false }).ok).toBe(true);
    await settle();
    expect(root.querySelector('[data-suggestion="s1"]')).toBe(row);
    expect(document.activeElement).toBe(acceptS3());
  });

  test("pressing Accept or Reject with the keyboard moves focus to the next suggestion, then back, then to the panel", async () => {
    const controller = setup();
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    const press = async (suggestion: string, action: string) => {
      const pressed = root.querySelector<HTMLButtonElement>(`[data-suggestion="${suggestion}"] [data-action="${action}"]`)!;
      pressed.focus();
      pressed.click();
      await settle();
    };
    const focused = () => {
      const active = document.activeElement!;
      return [active.closest("[data-suggestion]")?.getAttribute("data-suggestion"), active.getAttribute("data-action")];
    };
    // s2 and s3 share a block, so its list is drawn again; s1's block goes altogether.
    await press("s2", "reject");
    expect(focused()).toEqual(["s3", "reject"]);
    await press("s3", "accept");
    expect(focused()).toEqual(["s1", "accept"]);
    await press("s1", "accept");
    expect(document.activeElement).toBe(root.querySelector(".molat-suggestions-panel"));
    controller.run("undo");
    await settle();
    const acceptAll = root.querySelector<HTMLButtonElement>('[data-action="accept-all"]')!;
    acceptAll.focus();
    acceptAll.click();
    await settle();
    expect(document.activeElement).toBe(root.querySelector(".molat-suggestions-panel"));
  });

  test("holding Enter down on Accept presses it once", async () => {
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, setup());
    const accept = root.querySelector('[data-suggestion="s1"] [data-action="accept"]')!;
    const keydown = (repeat: boolean) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
      accept.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect([keydown(false), keydown(true)]).toEqual([false, true]);
  });

  test("when someone else resolves the focused suggestion, focus goes to the next one's text, not its Accept", async () => {
    const controller = setup();
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    root.querySelector<HTMLButtonElement>('[data-suggestion="s1"] [data-action="accept"]')!.focus();
    controller.run("rejectSuggestion", { suggestion: "s1" });
    await settle();
    expect(document.activeElement).toBe(root.querySelector('[data-suggestion="s2"] [data-action="show"]'));
  });

  test("focus on an author's row stays with that author when someone else resolves suggestions, and never goes to another author's Accept", async () => {
    const controller = setup();
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    button(root, "Accept all from ada").focus();
    // The writer's row comes first now.
    controller.run("rejectSuggestion", { suggestion: "s1" });
    await settle();
    expect([...root.querySelectorAll(".molat-suggestions-author-name")].map((name) => name.textContent)).toEqual(["writer (m1) (1)", "ada (1)"]);
    expect(document.activeElement).toBe(button(root, "Accept all from ada"));
    // Ada's row is gone.
    controller.run("rejectSuggestion", { suggestion: "s3" });
    await settle();
    expect(document.activeElement).toBe(root.querySelector('[data-suggestion="s2"] [data-action="show"]'));
  });

  test("typing in a block draws only that block's suggestions again, however many others there are", async () => {
    const elementsMade = async (blockCount: number): Promise<number> => {
      const blocks = Array.from({ length: blockCount }, (_, n): Block => ({ id: `b${n}`, type: "paragraph", content: [{ text: "Some " }, { text: "old", marks: [deletion(`r${n}`, ada)] }, { text: "new", marks: [insertion(`r${n}`, ada)] }] }));
      const controller = createTestEditor({ doc: { blocks } });
      const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
      const rows = [...root.querySelectorAll(".molat-suggestions-block")];
      const made = vi.spyOn(document, "createElement");
      controller.apply({ ops: [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: "Oh! " }] }], actor: ada, addToHistory: false });
      await settle();
      const count = made.mock.calls.length;
      made.mockRestore();
      const after = [...root.querySelectorAll(".molat-suggestions-block")];
      expect(after[1]!.textContent).toContain("Oh! Some");
      expect(after.map((row, n) => row === rows[n])).toEqual(rows.map((_, n) => n !== 1));
      return count;
    };
    const few = await elementsMade(5);
    expect(few).toBeGreaterThan(0);
    expect(await elementsMade(200)).toBe(few);
  });

  test("a suggestion made or moved shows in its place, with the others' rows kept", async () => {
    const controller = setup();
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    const order = () => [...root.querySelectorAll(".molat-suggestions-block")].map((block) => block.getAttribute("data-block"));
    const first = root.querySelector('[data-block="p1"]');
    const added: Block = { id: "p0", type: "paragraph", content: [{ text: "now", marks: [insertion("s0", ada)] }] };
    controller.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: added }], actor: ada, addToHistory: false });
    expect(order()).toEqual(["p1", "p0", "p2"]);
    controller.apply({ ops: [{ type: "move_block", blockId: "p2", parentId: null, index: 0 }], actor: ada, addToHistory: false });
    expect(order()).toEqual(["p2", "p1", "p0"]);
    expect(root.querySelector('[data-block="p1"]')).toBe(first);
  });

  test("Accept all and Reject all resolve every suggestion in one undo step", async () => {
    const controller = setup();
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    root.querySelector<HTMLButtonElement>('[data-action="accept-all"]')!.click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "acceptSuggestions", args: { suggestions: ["s1", "s2", "s3"] } });
    expect(findSuggestions(controller.doc)).toHaveLength(0);
    expect(textOf(controller, "p1")).toBe("Hello planet!");
    expect(textOf(controller, "p2")).toBe("Second block and ");

    expect(controller.run("undo").ok).toBe(true);
    expect(findSuggestions(controller.doc)).toHaveLength(3);

    root.querySelector<HTMLButtonElement>('[data-action="reject-all"]')!.click();
    await settle();
    expect(textOf(controller, "p1")).toBe("Hello world!");
    expect(textOf(controller, "p2")).toBe("Second  and x");
    expect(controller.run("undo").ok).toBe(true);
    expect(findSuggestions(controller.doc)).toHaveLength(3);
  });

  test("accepts or rejects everything from one author in one undo step", async () => {
    const controller = setup();
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    button(root, "Accept all from ada").click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "acceptSuggestions", args: { suggestions: ["s1", "s3"] } });
    expect(findSuggestions(controller.doc).map((suggestion) => suggestion.id)).toEqual(["s2"]);

    expect(controller.run("undo").ok).toBe(true);
    expect(findSuggestions(controller.doc)).toHaveLength(3);

    button(root, "Reject all from writer (m1)").click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "rejectSuggestions", args: { suggestions: ["s2"] } });
    expect(findSuggestions(controller.doc).map((suggestion) => suggestion.id)).toEqual(["s1", "s3"]);
  });

  const kindRows = (root: HTMLElement) => [...root.querySelectorAll(".molat-suggestions-kind-name")].map((name) => name.textContent);
  const labelOf = (root: HTMLElement, suggestion: string) => root.querySelector(`[data-suggestion="${suggestion}"] .molat-suggestions-kind`)?.textContent ?? null;
  /** The panel, with the kinds it is given: s1 and s3 Grammar, s2 none, and one for a suggestion that is gone. */
  async function panelWithKinds(controller: TestEditor): Promise<{ root: HTMLElement; panel: MolatSuggestionsPanel; kinds: Map<string, string> }> {
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    const panel = root.querySelector("molat-suggestions-panel") as MolatSuggestionsPanel;
    const kinds = new Map([["s1", "Grammar"], ["s3", "Grammar"], ["gone", "Tone"]]);
    panel.kinds = kinds;
    return { root, panel, kinds };
  }

  test("groups by kind once it is given the kinds: a count for each, and a label on each suggestion", async () => {
    const controller = setup();
    const { root, panel, kinds } = await panelWithKinds(controller);
    expect(kindRows(root)).toEqual(["Grammar (2)"]);
    expect(root.querySelector(".molat-suggestions-kinds")!.getAttribute("aria-label")).toBe("By kind");
    expect(root.querySelector(".molat-suggestions-kinds-heading")!.textContent).toBe("By kind");
    expect(["s1", "s2", "s3"].map((id) => labelOf(root, id))).toEqual(["Grammar", null, "Grammar"]);

    // The same map with another entry, set again: only the block it is in is drawn again.
    const first = root.querySelector('[data-block="p1"]');
    kinds.set("s2", "Clearer");
    panel.kinds = kinds;
    expect(kindRows(root)).toEqual(["Grammar (2)", "Clearer (1)"]);
    expect(labelOf(root, "s2")).toBe("Clearer");
    expect(root.querySelector('[data-block="p1"]')).toBe(first);

    controller.run("acceptSuggestion", { suggestion: "s2" });
    await settle();
    expect(kindRows(root)).toEqual(["Grammar (2)"]);
    panel.kinds = null;
    expect(kindRows(root)).toEqual([]);
    expect(root.querySelector(".molat-suggestions-kinds, .molat-suggestions-kinds-heading")).toBeNull();
    expect(labelOf(root, "s1")).toBeNull();
  });

  test("accepts or rejects everything of one kind in one undo step", async () => {
    const controller = setup();
    const { root } = await panelWithKinds(controller);
    button(root, "Accept all Grammar suggestions").click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "acceptSuggestions", args: { suggestions: ["s1", "s3"] } });
    expect(kindRows(root)).toEqual([]);
    expect(controller.run("undo").ok).toBe(true);
    await settle();
    expect(kindRows(root)).toEqual(["Grammar (2)"]);
    button(root, "Reject all Grammar suggestions").click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "rejectSuggestions", args: { suggestions: ["s1", "s3"] } });
    expect(findSuggestions(controller.doc).map((suggestion) => suggestion.id)).toEqual(["s2"]);
  });

  test("focus on a kind's row stays there when others are resolved, and never goes to another kind's Accept", async () => {
    const controller = setup();
    const { root, panel, kinds } = await panelWithKinds(controller);
    kinds.set("s1", "Clearer");
    panel.kinds = kinds;
    button(root, "Accept all Grammar suggestions").focus();
    controller.run("rejectSuggestion", { suggestion: "s1" });
    await settle();
    expect(document.activeElement).toBe(button(root, "Accept all Grammar suggestions"));
    kinds.set("s2", "Tone");
    panel.kinds = kinds;
    expect(document.activeElement).toBe(button(root, "Accept all Grammar suggestions"));
    controller.run("rejectSuggestion", { suggestion: "s3" });
    await settle();
    expect(document.activeElement).toBe(root.querySelector('[data-suggestion="s2"] [data-action="show"]'));
  });

  test("a kind is shown as text, and one with nothing to show counts as none", async () => {
    const controller = setup();
    const { root, panel } = await panelWithKinds(controller);
    const markup = '"><img src=x onerror=alert(1)>';
    panel.kinds = new Map<string, unknown>([["s1", markup], ["s2", " \n "], ["s3", 7]]) as never;
    expect(kindRows(root)).toEqual([`${markup} (1)`]);
    expect([labelOf(root, "s1"), labelOf(root, "s2"), labelOf(root, "s3")]).toEqual([markup, null, null]);
    expect(root.querySelector("img")).toBeNull();
    root.querySelector<HTMLButtonElement>('[data-action="accept-kind"]')!.click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "acceptSuggestions", args: { suggestions: ["s1"] } });
  });

  test("lists the first 20 kinds and says how many more there are, so a list of made-up kinds stays short", async () => {
    const blocks = Array.from({ length: 23 }, (_, n): Block => ({ id: `b${n}`, type: "paragraph", content: [{ text: "new", marks: [insertion(`r${n}`, ada)] }] }));
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, createTestEditor({ doc: { blocks } }));
    const panel = root.querySelector("molat-suggestions-panel") as MolatSuggestionsPanel;
    panel.kinds = new Map(blocks.map((_, n) => [`r${n}`, `Kind ${n}`]));
    expect(kindRows(root)).toEqual(Array.from({ length: 20 }, (_, n) => `Kind ${n} (1)`));
    expect(root.querySelector(".molat-suggestions-kinds")!.lastElementChild!.textContent).toBe("3 more kinds");
    expect(labelOf(root, "r22")).toBe("Kind 22");
  });

  test("the kinds can be set before the panel has an editor", async () => {
    const root = document.createElement("div");
    const panel = document.createElement("molat-suggestions-panel") as MolatSuggestionsPanel;
    panel.kinds = new Map([["s2", "Clearer"]]);
    root.append(panel);
    document.body.append(root);
    panel.controller = setup();
    await settle();
    expect(kindRows(root)).toEqual(["Clearer (1)"]);
  });

  test("accepts or rejects one suggestion from its row, and pressing the row moves the caret to it", async () => {
    const controller = setup();
    const root = await mount(`<molat-suggestions-panel></molat-suggestions-panel>`, controller);
    const row = root.querySelector('[data-suggestion="s2"]')!;
    row.querySelector<HTMLButtonElement>('[data-action="show"]')!.click();
    await settle();
    expect(controller.selection).toEqual(caret("p2", 7));
    expect(controller.focusCount).toBe(1);

    row.querySelector<HTMLButtonElement>('[data-action="reject"]')!.click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "rejectSuggestions", args: { suggestions: ["s2"] } });
    expect(textOf(controller, "p2")).toBe("Second  and x");
  });
});

/** A stand-in for Chromium's EditContext, enough for the view to mount on it. */
class FakeEditContext extends EventTarget {
  text = "";
  selectionStart = 0;
  selectionEnd = 0;
  updateText(): void {}
  updateSelection(): void {}
  updateControlBounds(): void {}
  updateSelectionBounds(): void {}
  updateCharacterBounds(): void {}
}

describe("review round: shortcuts, pressing, seams, alternatives, focus", () => {
  test("Mod+Alt+Enter accepts without splitting the block when the view uses EditContext", async () => {
    (window as unknown as { EditContext?: unknown }).EditContext = FakeEditContext;
    const element = document.createElement("molat-editor") as MolatEditor;
    element.viewOptions = { input: "editcontext" };
    document.body.append(element);
    const controller = setup(8);
    element.controller = controller;
    await settle();
    expect(element.view!.inputMode).toBe("editcontext");
    const event = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
    element.view!.dom.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(controller.runs.map((run) => run.command)).toEqual(["acceptSuggestion"]);
    expect(controller.doc.blocks).toHaveLength(2);
    expect(textOf(controller, "p1")).toBe("Hello planet!");
    expect(controller.run("undo").ok).toBe(true);
    expect(controller.doc.blocks).toHaveLength(2);
    expect(findSuggestions(controller.doc)).toHaveLength(3);
  });

  test("with the caret in no suggestion and the view on EditContext, Mod+Alt+Enter and Mod+Alt+Backspace do nothing", async () => {
    (window as unknown as { EditContext?: unknown }).EditContext = FakeEditContext;
    const element = document.createElement("molat-editor") as MolatEditor;
    element.viewOptions = { input: "editcontext" };
    document.body.append(element);
    const controller = setup(2);
    element.controller = controller;
    await settle();
    expect(element.view!.inputMode).toBe("editcontext");
    const before = controller.doc;
    const ran = controller.runs.length;
    for (const [key, code] of [["Enter", "Enter"], ["Backspace", "Backspace"]]) {
      const event = new KeyboardEvent("keydown", { key, code, ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
      element.view!.dom.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    expect(controller.runs.slice(ran)).toEqual([]);
    expect(controller.doc).toBe(before);
  });

  test("pressing in the text over a suggestion keeps its card open", async () => {
    const element = document.createElement("molat-editor") as MolatEditor;
    document.body.append(element);
    const cardElement = document.createElement("molat-suggestion-card") as MolatSuggestionCard;
    document.body.append(cardElement);
    const controller = setup(8);
    element.controller = cardElement.controller = controller;
    await settle();
    expect(cardElement.suggestion).toBe("s1");
    element.view!.dom.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    (cardElement.querySelector("ui-popover") as HTMLElement & { api: { setOpen(open: boolean, options?: { reason: string }): boolean } }).api.setOpen(false, { reason: "outside-press" });
    await settle();
    expect(cardElement.suggestion).toBe("s1");
    // And once the press ends, a press elsewhere dismisses it again.
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    (cardElement.querySelector("ui-popover") as HTMLElement & { api: { setOpen(open: boolean, options?: { reason: string }): boolean } }).api.setOpen(false, { reason: "outside-press" });
    await settle();
    expect(cardElement.suggestion).toBeNull();
  });

  const seamDoc = (): Doc => ({
    blocks: [{ id: "p1", type: "paragraph", content: [{ text: "ab", marks: [insertion("s1", ada)] }, { text: "cd", marks: [insertion("s2", ada)] }] }],
  });

  test("at the seam between two suggestions the caret belongs to the one that starts there", () => {
    const doc = seamDoc();
    expect(suggestionAtCaret(doc, caret("p1", 0))?.id).toBe("s1");
    expect(suggestionAtCaret(doc, caret("p1", 1))?.id).toBe("s1");
    expect(suggestionAtCaret(doc, caret("p1", 2))?.id).toBe("s2");
    expect(suggestionAtCaret(doc, caret("p1", 4))?.id).toBe("s2");
  });

  test("Mod+Alt+Backspace at a seam rejects the suggestion that starts there", async () => {
    const element = document.createElement("molat-editor") as MolatEditor;
    document.body.append(element);
    const controller = createTestEditor({ doc: seamDoc(), selection: caret("p1", 2) });
    element.controller = controller;
    await settle();
    element.view!.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", code: "Backspace", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    expect(controller.runs.at(-1)).toEqual({ command: "rejectSuggestion", args: { suggestion: "s2" } });
    expect(textOf(controller, "p1")).toBe("ab");
  });

  test("an empty alternative doesn't shift which wording a button applies", async () => {
    const controller = setup(8);
    const root = await mount(`<molat-suggestion-card></molat-suggestion-card>`, controller);
    (root.querySelector("molat-suggestion-card") as MolatSuggestionCard).details = async () => ({ alternatives: ["", "bounds", "springs"] });
    await lookupDone();
    const buttons = [...card().querySelectorAll<HTMLButtonElement>("[data-alternative]")];
    expect(buttons.map((alternative) => alternative.textContent)).toEqual(["bounds", "springs"]);
    buttons[1]!.click();
    await settle();
    expect(textOf(controller, "p1")).toBe("Hello springs!");
  });

  test("after Alt+F10 and a press on Accept, the text has focus again", async () => {
    const element = document.createElement("molat-editor") as MolatEditor;
    document.body.append(element);
    const cardElement = document.createElement("molat-suggestion-card") as MolatSuggestionCard;
    document.body.append(cardElement);
    const controller = setup(8);
    element.controller = cardElement.controller = controller;
    await settle();
    const surface = element.view!.dom;
    surface.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", altKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(cardButton("accept"));
    cardButton("accept").click();
    await settle();
    expect(textOf(controller, "p1")).toBe("Hello planet!");
    expect(surface.contains(document.activeElement)).toBe(true);
  });
});
