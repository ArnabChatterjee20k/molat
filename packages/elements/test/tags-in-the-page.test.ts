// @vitest-environment happy-dom
// A tag that comes with the page stays empty until it has a controller: React may still have to hydrate it, and
// draws the page again when it finds content it didn't render.
import { createEditor, type Doc } from "@molat/engine";
import { afterEach, expect, test } from "vitest";
import "./dom.ts";
import { settle } from "./dom.ts";
import { type EditorElement, MolatPresentation, MolatSlashMenu, MolatStreamStatus, MolatToolbar, type StreamSession } from "../src/index.ts";

afterEach(() => document.body.replaceChildren());

const doc: Doc = { blocks: [{ id: "a", type: "heading", attrs: { level: 1 }, content: [{ text: "Hi" }] }] };

let lastTag = 0;
/** An element whose tag is in the page before a script defines it. */
function inThePage<T extends EditorElement>(base: new () => T): T {
  const tag = `in-the-page-${++lastTag}`;
  const element = document.body.appendChild(document.createElement(tag));
  customElements.define(tag, class extends (base as unknown as typeof HTMLElement) {});
  return element as unknown as T;
}

test("a tag in the page fills itself in when it gets a controller, and is then like one a script made", () => {
  for (const base of [MolatToolbar, MolatSlashMenu, MolatPresentation]) {
    const element = inThePage<EditorElement>(base);
    expect(element.childNodes).toHaveLength(0);
    const made = document.body.appendChild(new base());
    expect(made.childElementCount).toBeGreaterThan(0);

    element.controller = createEditor({ doc });
    made.controller = createEditor({ doc });
    const markup = (from: Element) => from.innerHTML.replace(/-\d+/g, "").replace(/>\s+</g, "><");
    expect(markup(element)).toBe(markup(made));
  }
});

test("moving an empty tag, or taking its controller away, breaks nothing", () => {
  const toolbar = inThePage(MolatToolbar);
  document.body.append(toolbar);
  expect(toolbar.childNodes).toHaveLength(0);
  toolbar.controller = createEditor({ doc });
  const filled = toolbar.childElementCount;
  toolbar.controller = null;
  document.body.append(toolbar);
  expect(toolbar.childElementCount).toBe(filled);
});

test("the table grid in the toolbar is there from the start", () => {
  const toolbar = document.body.appendChild(new MolatToolbar());
  expect(toolbar.querySelector("molat-table-picker")!.childElementCount).toBeGreaterThan(0);
});

test("the status of an answer needs only its session", async () => {
  const status = inThePage(MolatStreamStatus);
  expect(status.childNodes).toHaveLength(0);
  status.session = { state: "streaming", pending: "", error: null, subscribe: () => () => {}, cancel: () => ({ ok: true, value: undefined }) } as unknown as StreamSession;
  await settle();
  expect(status.textContent).toContain("Writing…");
});
