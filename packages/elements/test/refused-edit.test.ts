// @vitest-environment happy-dom
import { createEditor, type Actor, type Block, type BlockSuggestion, type Doc, type Editor, type Selection } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { refusedEditCode } from "../src/refused-edit.ts";
import "../src/editor.ts";
import type { MolatEditor, MolatEditorEventMap } from "../src/editor.ts";

afterEach(() => document.body.replaceChildren());

const writer: Actor = { kind: "agent", id: "writer" };
const at = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });
const p = (id: string, text: string, suggestion?: BlockSuggestion): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [], ...(suggestion ? { suggestion } : {}) });

/** "Moved from here" above a line, with the moved block below it. */
const movedAway: Doc = {
  blocks: [
    p("spot", "", { kind: "remove", suggestion: "s1", author: writer, moved: "moved" }),
    p("line", "below"),
    p("moved", "moved", { kind: "move", suggestion: "s1", author: writer, from: "spot" }),
  ],
};

function mount(doc: Doc, selection: Selection) {
  const controller = createEditor({ doc, selection });
  const element = document.createElement("molat-editor") as MolatEditor;
  element.controller = controller;
  document.body.append(element);
  element.view!.focus();
  const events: MolatEditorEventMap["molat-edit-refused"]["detail"][] = [];
  element.addEventListener("molat-edit-refused", (event) => events.push(event.detail));
  const surface = element.view!.dom;
  const send = (inputType: string, data?: string) => surface.dispatchEvent(new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true, ...(data !== undefined ? { data } : {}) }));
  return { element, controller, surface, events, send, shown: () => element.querySelector(".molat-refused-edit")!.textContent };
}

const select = (controller: Editor, selection: Selection, actor: Actor = controller.actor) => {
  const moved = controller.apply({ ops: [], actor, selectionAfter: selection, addToHistory: false });
  expect(moved.ok).toBe(true);
};

describe("<molat-editor> and refused edits", () => {
  it("tells the page and shows why, in words that name no block or command", () => {
    const { events, send, shown } = mount(movedAway, at("line", 0));
    send("deleteContentBackward");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ command: "deleteBackward", code: "moved_text_place" });
    expect(shown()).toBe(events[0]!.message);
    expect(shown()).toContain("Accept or reject the move first");
    expect(shown()).not.toMatch(/spot|findBlockSuggestions/);
  });

  it("says one reason once while it stands, and writes the region once", () => {
    const { element, events, send } = mount(movedAway, at("line", 0));
    send("deleteContentBackward");
    const writes = new MutationObserver(() => {});
    writes.observe(element.querySelector(".molat-refused-edit")!, { childList: true, characterData: true, subtree: true });
    for (let i = 0; i < 20; i++) send("deleteContentBackward");
    expect(events).toHaveLength(1);
    expect(writes.takeRecords()).toEqual([]);
    writes.disconnect();
  });

  it("takes the message away on the person's next edit or caret move, and says it again after that", () => {
    const { controller, events, send, shown } = mount(movedAway, at("line", 0));
    send("deleteContentBackward");
    select(controller, at("line", 2));
    expect(shown()).toBe("");
    select(controller, at("line", 0));
    send("deleteContentBackward");
    expect(events).toHaveLength(2);
    expect(shown()).not.toBe("");
    send("insertText", "X");
    expect(shown()).toBe("");
  });

  it("keeps the message while someone else edits", () => {
    const { controller, send, shown } = mount(movedAway, at("line", 0));
    send("deleteContentBackward");
    controller.applyRemote({ ops: [{ type: "insert_inline", blockId: "moved", offset: 0, inlines: [{ text: "Z" }] }], actor: writer, addToHistory: false });
    expect(shown()).not.toBe("");
  });

  it("takes the message away on Escape, when focus leaves, when read-only, and after a refusal that needs no message", () => {
    const { element, surface, send, shown, events } = mount(movedAway, at("line", 0));
    const takeAways = [
      () => surface.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      () => surface.dispatchEvent(new FocusEvent("blur")),
      () => send("historyUndo"),
      () => (element.readOnly = true),
    ];
    for (const takeAway of takeAways) {
      send("deleteContentBackward");
      expect(shown()).not.toBe("");
      takeAway();
      expect(shown()).toBe("");
    }
    expect(events).toHaveLength(takeAways.length);
  });

  it("shows nothing itself when the page prevents the event", () => {
    const { element, events, send, shown } = mount(movedAway, at("line", 0));
    element.addEventListener("molat-edit-refused", (event) => event.preventDefault());
    send("deleteContentBackward");
    send("deleteContentBackward");
    expect(events).toHaveLength(1);
    expect(shown()).toBe("");
  });

  describe("on a to-do that someone else suggested a change to, while suggesting", () => {
    const other: Actor = { kind: "user", id: "someone-else" };
    const item = (id: string, change: Partial<Block> = {}): Block => ({ id, type: "task_item", children: [p(`${id}-text`, id)], ...change });
    const list: Doc = { blocks: [{ id: "list", type: "task_list", children: [item("first"), item("second", { attrs: { checked: true }, suggestion: { kind: "set", suggestion: "s1", author: other, previous: { blockType: "task_item" } } })] }] };

    function suggesting() {
      const mounted = mount(list, at("second-text", 0));
      expect(mounted.controller.run("setSuggesting", { on: true }).ok).toBe(true);
      const press = (key: string, more: KeyboardEventInit = {}) => {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more });
        mounted.surface.dispatchEvent(event);
        return event;
      };
      return { ...mounted, press };
    }

    it.each<[string, KeyboardEventInit, string]>([
      ["Tab", {}, "indent"],
      ["Enter", { ctrlKey: true }, "toggleChecked"],
    ])("says why %s %o did nothing, and the browser does nothing else", (key, more, command) => {
      const { controller, events, press, shown } = suggesting();
      const before = controller.doc;
      expect(press(key, more).defaultPrevented).toBe(true);
      expect(controller.doc).toEqual(before);
      expect(events).toMatchObject([{ command, code: "pending_suggestion" }]);
      expect(shown()).toBe(events[0]!.message);
    });

    it("says why a click on the box did nothing, until the next edit", () => {
      const { element, controller, events, send, shown } = suggesting();
      const before = controller.doc;
      element.querySelector<HTMLInputElement>('[data-block-id="second"] > input')!.click();
      expect(controller.doc).toEqual(before);
      expect(events).toMatchObject([{ command: "toggleChecked", code: "pending_suggestion" }]);
      expect(shown()).toBe(events[0]!.message);
      send("insertText", "x");
      expect(shown()).toBe("");
    });
  });

  it("copes with a listener that takes the editor down", () => {
    const { element, send } = mount(movedAway, at("line", 0));
    element.addEventListener("molat-edit-refused", () => (element.controller = createEditor({ doc: { blocks: [p("other", "other")] } })));
    send("deleteContentBackward");
    expect(element.textContent).toBe("other");
  });

  it("stays quiet when a key has nothing to do", () => {
    const { events, send, shown } = mount({ blocks: [p("only", "text")] }, at("only", 0));
    send("deleteContentBackward");
    send("historyUndo");
    send("historyRedo");
    expect(events).toEqual([]);
    expect(shown()).toBe("");
  });

  it("still gives the page's own onEditRefused every refusal, with the engine's error", () => {
    const codes: string[] = [];
    const element = document.createElement("molat-editor") as MolatEditor;
    element.viewOptions = { onEditRefused: ({ error }) => codes.push(error.code) };
    element.controller = createEditor({ doc: { blocks: [p("only", "text")] }, selection: at("only", 0) });
    document.body.append(element);
    element.view!.dom.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
    expect(codes).toEqual(["command_not_applicable"]);
  });

  it("says why Mod+Alt+Enter can't accept a suggestion inside another one", () => {
    const doc: Doc = {
      blocks: [
        p("spot", "", { kind: "remove", suggestion: "s1", author: writer, moved: "moved" }),
        { id: "quote", type: "blockquote", suggestion: { kind: "insert", suggestion: "s2", author: writer }, children: [p("in", "new"), p("moved", "moved", { kind: "move", suggestion: "s1", author: writer, from: "spot" })] },
      ],
    };
    const { surface, events } = mount(doc, at("moved", 1));
    surface.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    expect(events).toMatchObject([{ command: "acceptSuggestion", code: "needs_outer_accept" }]);
  });
});

describe("refusedEditCode", () => {
  const doc: Doc = {
    blocks: [
      p("gone", "a", { kind: "remove", suggestion: "s1", author: writer }),
      p("spot", "", { kind: "remove", suggestion: "s2", author: writer, moved: "x" }),
      p("set", "b", { kind: "set", suggestion: "s3", author: writer, previous: { blockType: "heading" } }),
    ],
  };
  const cases: [string, string, Record<string, unknown> | undefined, string | null][] = [
    ["insertText", "suggestion_unsupported", { blockId: "gone" }, "suggested_removal"],
    ["deleteBackward", "suggestion_unsupported", { blockId: "spot" }, "moved_text_place"],
    ["toggleList", "suggestion_unsupported", { blockId: "set" }, "pending_suggestion"],
    ["insertRowAfter", "suggestion_unsupported", { edit: "changing the structure of a table" }, "not_suggestable"],
    ["deleteBackward", "command_not_applicable", { blockId: "gone", suggestion: "s1" }, "inside_suggestion"],
    ["deleteBackward", "command_not_applicable", undefined, null],
    ["insertText", "read_only_content", { blockId: "u" }, "read_only_content"],
    ["undo", "undo_conflict", undefined, "undo_conflict"],
    ["undo", "schema_violation", undefined, "undo_conflict"],
    ["redo", "schema_violation", undefined, "redo_conflict"],
    ["insertContent", "schema_violation", undefined, "does_not_fit"],
    ["insertContent", "too_large", undefined, "too_large"],
    ["indent", "too_deep", undefined, "too_deep"],
    ["undo", "nothing_to_undo", undefined, null],
    ["myCommand", "command_failed", undefined, null],
    ["myCommand", "constructor", undefined, null],
  ];
  for (const [command, code, details, expected] of cases) {
    it(`${code} from ${command}${details ? ` with ${Object.keys(details).join(" and ")}` : ""} is ${expected ?? "not told"}`, () => {
      expect(refusedEditCode({ command, error: { code, message: "agent wording", ...(details ? { details } : {}) } }, doc)).toBe(expected);
    });
  }
});
