// @vitest-environment happy-dom
// A tag that comes with the page stays empty until it has a controller: React may still have to hydrate it, and
// draws the page again when it finds content it didn't render.
import { createEditor, type Doc } from "@molat/engine";
import { afterEach, expect, test, vi } from "vitest";
import "./dom.ts";
import { settle } from "./dom.ts";
import { type EditorElement, MolatBubbleMenu, MolatPresentation, MolatSlashMenu, MolatStreamStatus, MolatSuggestionCard, MolatToolbar, type StreamSession } from "../src/index.ts";

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const doc: Doc = { blocks: [{ id: "a", type: "heading", attrs: { level: 1 }, content: [{ text: "Hi" }] }] };

const streaming = { state: "streaming", pending: "", error: null, subscribe: () => () => {}, cancel: () => ({ ok: true, value: undefined }) } as unknown as StreamSession;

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
  status.session = streaming;
  await settle();
  expect(status.textContent).toContain("Writing…");
});

test("without a controller it fills itself in after a moment and says what is missing, and works once it gets one", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const toolbar = inThePage(MolatToolbar);
  vi.advanceTimersByTime(2900);
  expect(toolbar.childNodes).toHaveLength(0);
  expect(warn).not.toHaveBeenCalled();
  vi.advanceTimersByTime(200);
  const bold = toolbar.querySelector<HTMLButtonElement>('button[aria-label="Bold"]')!;
  expect(bold).not.toBeNull();
  expect(warn.mock.calls).toEqual([[expect.stringContaining(`<${toolbar.localName}> has no controller yet`)]]);

  toolbar.controller = createEditor({ doc });
  expect(toolbar.querySelector('button[aria-label="Bold"]')).toBe(bold);
  await vi.advanceTimersByTimeAsync(100);
  bold.click();
  await vi.advanceTimersByTimeAsync(100);
  expect(toolbar.controller.activeMarks().map((mark) => mark.type)).toEqual(["bold"]);
  vi.advanceTimersByTime(5000);
  expect(warn).toHaveBeenCalledTimes(1);
});

test("a tag that gets its controller in time says nothing", () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  inThePage(MolatToolbar).controller = createEditor({ doc });
  vi.advanceTimersByTime(5000);
  expect(warn).not.toHaveBeenCalled();
});

test("a tag taken out of the page before then stays empty, and waits again when it is put back", () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const toolbar = inThePage(MolatToolbar);
  toolbar.remove();
  vi.advanceTimersByTime(5000);
  expect(toolbar.childNodes).toHaveLength(0);
  document.body.append(toolbar);
  vi.advanceTimersByTime(3000);
  expect(toolbar.childElementCount).toBeGreaterThan(0);
});

test("the page's own listeners on an empty tag work once it is filled in, and filling in doesn't move the focus", () => {
  const field = document.body.appendChild(document.createElement("input"));
  const toolbar = inThePage(MolatToolbar);
  const heard: string[] = [];
  for (const type of ["click", "keydown", "focusin"]) toolbar.addEventListener(type, () => heard.push(type));
  field.focus();
  toolbar.controller = createEditor({ doc });
  expect(document.activeElement).toBe(field);

  const bold = toolbar.querySelector<HTMLButtonElement>('button[aria-label="Bold"]')!;
  bold.focus();
  expect(document.activeElement).toBe(bold);
  bold.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  bold.click();
  expect(new Set(heard)).toEqual(new Set(["click", "keydown", "focusin"]));
});

test("the status of an answer doesn't ask for a controller, and shows a session it got while out of the page", () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  inThePage(MolatStreamStatus);
  const status = inThePage(MolatStreamStatus);
  status.remove();
  status.session = streaming;
  document.body.append(status);
  expect(status.textContent).toContain("Writing…");
  vi.advanceTimersByTime(5000);
  expect(warn).not.toHaveBeenCalled();
});

test("a presentation opened before it has a controller is open when the controller arrives", async () => {
  const presentation = inThePage(MolatPresentation);
  presentation.open();
  await settle();
  presentation.controller = createEditor({ doc });
  await settle();
  expect(presentation.isOpen).toBe(true);
  expect(presentation.slides).toHaveLength(1);
});

test("methods called on an empty tag do nothing", () => {
  expect(inThePage(MolatBubbleMenu).focusFloatingMenu()).toBe(false);
  expect(inThePage(MolatSuggestionCard).focusFloatingMenu()).toBe(false);
  expect(() => inThePage(MolatSlashMenu).replaceSource({ id: "i", type: "image", attrs: { src: "a.png" } })).not.toThrow();
});
