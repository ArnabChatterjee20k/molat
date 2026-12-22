// A list can hold a block that isn't an item: text of a type this client doesn't know, or a paragraph
// other ops moved in. Taking such a block out of its list must keep it, never count it as an emptied item.
import { describe, expect, it } from "vitest";
import { createState, runCommand } from "../src/index.ts";
import type { Actor, Block, EditorState, Selection } from "../src/index.ts";

const user: Actor = { kind: "user", id: "u" };
const paragraph = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
const item = (id: string): Block => ({ id: `item-${id}`, type: "list_item", children: [paragraph(id)] });
const unknown: Block = { id: "kept", type: "future_item", content: [{ text: "kept" }] };

/** The blocks as text: `type[…]` for a container, the text of a text block. */
const outline = (blocks: readonly Block[]): string => blocks.map((block) => (block.children ? `${block.type}[${outline(block.children)}]` : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""))).join(" ");

const commands = [["outdent", undefined], ["toggleList", { type: "bullet_list" }]] as const;
const places: readonly [place: string, children: readonly Block[]][] = [
  ["first", [unknown, item("a"), item("b")]],
  ["in the middle", [item("a"), unknown, item("b")]],
  ["last", [item("a"), item("b"), unknown]],
];

function inList(children: readonly Block[], selection: Selection, isNested = false): EditorState {
  const list: Block = { id: "list", type: "bullet_list", children };
  const blocks: Block[] = isNested ? [{ id: "outer", type: "bullet_list", children: [{ id: "top", type: "list_item", children: [paragraph("o"), list] }] }] : [list];
  return createState({ doc: { blocks }, selection });
}

const across = (children: readonly Block[]): Selection => {
  const textOf = (block: Block) => (block.content ? block.id : block.children![0]!.id);
  return { kind: "text", anchor: { blockId: textOf(children[0]!), offset: 0 }, head: { blockId: textOf(children[2]!), offset: 1 } };
};

describe("a block in a list that is not an item", () => {
  for (const [command, args] of commands) {
    for (const [place, children] of places) {
      const names = children.map((child) => child.id.replace("item-", ""));

      it(`moves out whole with the items around it: ${command}, ${place}`, () => {
        for (const selection of [across(children), { kind: "blocks", blockIds: ["list"] } as const]) {
          const result = runCommand(inList(children, selection), command, args, user);
          if (!result.ok) throw new Error(result.error.message);
          expect(outline(result.value.state.doc.blocks)).toBe(names.join(" "));
          expect(result.value.state.doc.blocks.find((block) => block.id === "kept")).toEqual(unknown);
        }
      });

      it(`moves out whole on its own, leaving the items around it in lists: ${command}, ${place}`, () => {
        const result = runCommand(inList(children, { kind: "blocks", blockIds: ["kept"] }), command, args, user);
        if (!result.ok) throw new Error(result.error.message);
        const at = names.indexOf("kept");
        const listOf = (ids: readonly string[]) => (ids.length > 0 ? [`bullet_list[${ids.map((id) => `list_item[${id}]`).join(" ")}]`] : []);
        expect(outline(result.value.state.doc.blocks)).toBe([...listOf(names.slice(0, at)), "kept", ...listOf(names.slice(at + 1))].join(" "));
      });

      it(`is refused, never thrown, in a nested list, where it can't become an item: ${command}, ${place}`, () => {
        for (const selection of [across(children), { kind: "blocks", blockIds: ["kept"] } as const]) {
          const result = runCommand(inList(children, selection, true), command, args, user);
          expect(result.ok ? "ok" : result.error.code).toMatch(/^(read_only_content|command_not_applicable)$/);
        }
      });

      // Only outdent reaches this one: selecting the items after the block too is refused as well.
      if (command === "outdent" && place !== "last") {
        it(`says what helps when it can't take the items after it along: ${place}`, () => {
          const result = runCommand(inList(children, { kind: "blocks", blockIds: ["kept"] }, true), command, args, user);
          expect(result.ok ? undefined : result.error.fix).toBe("Move or remove this block first.");
        });
      }
    }

    it(`keeps a paragraph that ops run before the command moved into the list: ${command}`, () => {
      const state = createState({ doc: { blocks: [{ id: "list", type: "bullet_list", children: [item("a"), item("b")] }, paragraph("p")] }, selection: across([item("a"), item("a"), item("b")]) });
      const result = runCommand(state, command, args, user, { before: { ops: [{ type: "move_block", blockId: "p", parentId: "list", index: 1 }] } });
      if (!result.ok) throw new Error(result.error.message);
      expect(outline(result.value.state.doc.blocks)).toBe("a p b");
    });
  }
});
