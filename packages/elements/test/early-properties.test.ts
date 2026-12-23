// @vitest-environment happy-dom
// Frameworks can set properties on a Molat tag before the element is defined (Svelte 5, Vue `.prop`,
// any app rendering before defineElements() resolves). Those values must still reach the setters.
import { afterEach, describe, expect, it } from "vitest";
import "./dom.ts";
import { MolatEditor, MolatSlashMenu } from "../src/index.ts";
import { EditorElement } from "../src/editor-element.ts";
import { countedController } from "../../../test-support/typing.ts";
import { defineBlock } from "@molat/engine";

afterEach(() => document.body.replaceChildren());

let lastTag = 0;
/** Sets properties on a not-yet-defined tag, puts it in the page, then defines it, as a late script would. */
function defineAfterProps<T extends HTMLElement>(base: CustomElementConstructor, props: Record<string, unknown>): T {
  const tag = `early-props-${++lastTag}`;
  const element = document.createElement(tag);
  Object.assign(element, props);
  document.body.append(element);
  customElements.define(tag, class extends (base as unknown as typeof HTMLElement) {});
  return element as T;
}

describe("properties set before the element is defined", () => {
  it("reach <molat-editor>: the view mounts with that controller and delay", () => {
    const { controller } = countedController("early");
    const options = { placeholder: "Write" };
    const editor = defineAfterProps<MolatEditor>(MolatEditor, { controller, docChangeDelay: 20, viewOptions: options });
    expect(editor.view).not.toBeNull();
    expect(editor.controller).toBe(controller);
    expect(editor.docChangeDelay).toBe(20);
    expect(editor.viewOptions).toBe(options);
    expect(Object.hasOwn(editor, "controller")).toBe(false);
    expect(editor.textContent).toBe("early");
  });

  it("reach <molat-editor>: the names of authors", () => {
    const { controller } = countedController("early");
    const editor = defineAfterProps<MolatEditor>(MolatEditor, { controller, authorNames: () => "Ada" });
    expect(editor.authorNames?.({ kind: "user", id: "a" })).toBe("Ada");
    expect(editor.view!.authorNames?.({ kind: "user", id: "a" })).toBe("Ada");
  });

  it("reach chrome elements (EditorElement): the controller is subscribed", () => {
    const { controller, activeSubscriptions } = countedController("x");
    class Chrome extends EditorElement {
      protected build(): void {}
      protected update(): void {}
    }
    const chrome = defineAfterProps<Chrome>(Chrome, { controller });
    expect(chrome.controller).toBe(controller);
    expect(Object.hasOwn(chrome, "controller")).toBe(false);
    expect(activeSubscriptions()).toBe(1);
  });

  it("reach the slash menu's surface", () => {
    const menu = defineAfterProps<MolatSlashMenu>(MolatSlashMenu, { surface: "notes" });
    expect(menu.getAttribute("surface")).toBe("notes");
    expect(Object.hasOwn(menu, "surface")).toBe(false);
  });

  it("reach the slash menu's blocks: each entry is listed once, after the built-ins", () => {
    const poll = defineBlock({ type: "poll", spec: { kind: "atom" }, menu: { label: "Poll", command: "selectAll" } });
    const blocks = [poll];
    const menu = defineAfterProps<MolatSlashMenu>(MolatSlashMenu, { blocks, controller: countedController("x").controller });
    expect(menu.blocks).toBe(blocks);
    expect(Object.hasOwn(menu, "blocks")).toBe(false);
    const values = [...menu.querySelectorAll("ui-trigger-menu-item")].map((item) => item.getAttribute("value"));
    expect(values.slice(-2)).toEqual(["table_of_contents", "block:poll"]);
    expect(new Set(values).size).toBe(values.length);
  });
});
