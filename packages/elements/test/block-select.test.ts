// @vitest-environment happy-dom
// The toolbar's block-type select on a real <molat-editor>: a pointer choice gives the text focus back before the command runs.
import type { Doc } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import type { MolatEditor } from "../src/index.ts";
import { cleanup, settle } from "./dom.ts";

afterEach(cleanup);

const doc: Doc = { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "Hello" }] }] };

describe("the toolbar's block-type select", () => {
  test("a choice made with the pointer runs setBlockType with focus already back in the text", async () => {
    const root = document.createElement("div");
    root.innerHTML = `<molat-toolbar></molat-toolbar><molat-editor id="text"></molat-editor>`;
    document.body.append(root);
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    element.doc = doc;
    await settle();
    const editor = element.controller!;
    root.querySelector<HTMLElement & { controller: unknown }>("molat-toolbar")!.controller = editor;
    await settle();
    const caret = { blockId: "p1", offset: 2 };
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret }, addToHistory: false });
    // The pointer is on the select's trigger, so focus is there until the text takes it back.
    root.querySelector<HTMLElement>(".molat-block-select-trigger")!.focus();
    expect(document.activeElement).not.toBe(element.view!.dom);

    const focusWhenRun: (Element | null)[] = [];
    const run = editor.run.bind(editor);
    editor.run = ((command: string, ...rest: unknown[]) => {
      if (command === "setBlockType") focusWhenRun.push(document.activeElement);
      return (run as (...args: unknown[]) => unknown)(command, ...rest);
    }) as typeof editor.run;

    const select = root.querySelector("ui-select") as HTMLElement & { api: { setValue(value: string): boolean } };
    select.api.setValue("heading-2");
    await settle();

    expect(focusWhenRun).toEqual([element.view!.dom]);
    expect(editor.doc.blocks[0]).toMatchObject({ type: "heading", attrs: { level: 2 } });
    expect(document.activeElement).toBe(element.view!.dom);
  });
});
