// @vitest-environment happy-dom
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import { button, cleanup, isPressed, mount, settle } from "./dom.ts";
import { caret, createFakeController, paragraph, range } from "./fake-controller.ts";

afterEach(cleanup);

type Popover = HTMLElement & { open: boolean; api: { setOpen(open: boolean, options?: { reason: string }): boolean } };

function setup() {
  const controller = createFakeController({
    doc: { blocks: [paragraph("Hello world", undefined, "p1")] },
    selection: caret("p1", 0),
  });
  return { controller };
}

async function mountMenu(controller: ReturnType<typeof setup>["controller"]) {
  const root = await mount(`<molat-bubble-menu></molat-bubble-menu><molat-link-popover></molat-link-popover>`, controller);
  const popover = root.querySelector("molat-bubble-menu ui-popover") as Popover;
  const content = document.querySelector(".molat-bubble-menu-content") as HTMLElement;
  return { root, popover, content };
}

function pointer(type: "pointerdown" | "pointerup") {
  document.dispatchEvent(new PointerEvent(type, { bubbles: true }));
}

function key() {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
}

describe("<molat-bubble-menu>", () => {
  test("opens over a non-empty selection, next to its rectangle, and closes when it collapses", async () => {
    const { controller } = setup();
    controller.rectOf = () => ({ x: 200, y: 300, width: 60, height: 18 });
    const { popover, content } = await mountMenu(controller);
    expect(popover.open).toBe(false);

    controller.select(range("p1", 0, 5));
    await settle();
    expect(popover.open).toBe(true);
    // ui-sdk placed it beside the selection, and scales it from there.
    expect(content.style.getPropertyValue("--transform-origin")).not.toBe("");
    expect(content.getAttribute("data-side")).toBe("top");

    controller.select(caret("p1", 3));
    await settle();
    expect(popover.open).toBe(false);
  });

  test("waits until the pointer that's dragging out the selection is released", async () => {
    const { controller } = setup();
    const { popover } = await mountMenu(controller);
    pointer("pointerdown");
    controller.select(range("p1", 0, 3));
    await settle();
    expect(popover.open).toBe(false);

    pointer("pointerup");
    await settle();
    expect(popover.open).toBe(true);
  });

  test("skips the entrance animation when the selection was made with the keyboard", async () => {
    const { controller } = setup();
    const { content } = await mountMenu(controller);
    key();
    controller.select(range("p1", 0, 3));
    await settle();
    expect(content.hasAttribute("data-molat-instant")).toBe(true);
  });

  test("Escape closes it without the exit animation", async () => {
    const { controller } = setup();
    const { popover, content } = await mountMenu(controller);
    pointer("pointerdown");
    pointer("pointerup");
    controller.select(range("p1", 0, 3));
    await settle();
    expect(content.hasAttribute("data-molat-instant")).toBe(false);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    popover.api.setOpen(false, { reason: "escape-key" });
    await settle();
    expect(content.hasAttribute("data-molat-instant")).toBe(true);
  });

  test("animates in when the selection was made with a pointer", async () => {
    const { controller } = setup();
    const { content } = await mountMenu(controller);
    pointer("pointerdown");
    pointer("pointerup");
    controller.select(range("p1", 0, 3));
    await settle();
    expect(content.hasAttribute("data-molat-instant")).toBe(false);
  });

  test("stays closed after Escape until the selection changes", async () => {
    const { controller } = setup();
    const { popover } = await mountMenu(controller);
    controller.select(range("p1", 0, 3));
    await settle();
    popover.api.setOpen(false, { reason: "escape-key" });
    await settle();

    controller.run("toggleMark", { type: "bold" });
    await settle();
    expect(popover.open).toBe(false);

    controller.select(range("p1", 0, 5));
    await settle();
    expect(popover.open).toBe(true);
  });

  test("stays closed while the selection is off screen", async () => {
    const { controller } = setup();
    controller.rectOf = () => null;
    const { popover } = await mountMenu(controller);
    controller.select(range("p1", 0, 3));
    await settle();
    expect(popover.open).toBe(false);
  });

  test("its buttons format the selection and show the marks on it", async () => {
    const { controller } = setup();
    const { content } = await mountMenu(controller);
    controller.select(range("p1", 0, 5));
    await settle();

    button(content, "Bold").click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "toggleMark", args: { type: "bold" } });
    expect(isPressed(button(content, "Bold"))).toBe(true);
  });

  test("pressing a button keeps focus in the editor", async () => {
    const { controller } = setup();
    const { content } = await mountMenu(controller);
    controller.select(range("p1", 0, 5));
    await settle();
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button(content, "Italic").dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
  });

  test("stays open when a press hands focus back to the editor", async () => {
    const { controller } = setup();
    const { popover, content } = await mountMenu(controller);
    controller.select(range("p1", 0, 5));
    await settle();

    // ui-sdk focuses the pressed toggle; returning focus to the editor reads as focus-out.
    button(content, "Bold").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    popover.api.setOpen(false, { reason: "focus-out" });
    pointer("pointerup");
    await settle();
    expect(popover.open).toBe(true);

    // Focus leaving later, with no press, still closes it.
    popover.api.setOpen(false, { reason: "focus-out" });
    await settle();
    expect(popover.open).toBe(false);
  });

  test("the link button hands over to the link popover", async () => {
    const { controller } = setup();
    const { root, popover, content } = await mountMenu(controller);
    controller.select(range("p1", 0, 5));
    await settle();

    pointer("pointerdown");
    pointer("pointerup");
    button(content, "Link").click();
    await settle();
    expect(popover.open).toBe(false);
    // It steps aside at once, so only the link popover animates in that spot.
    expect(content.hasAttribute("data-molat-instant")).toBe(true);
    expect((root.querySelector("molat-link-popover") as HTMLElement & { isEditing: boolean }).isEditing).toBe(true);
  });

  test("the link button opens the link popover it names", async () => {
    const { controller } = setup();
    const root = await mount(
      `<molat-link-popover id="other"></molat-link-popover><molat-bubble-menu link-popover="mine"></molat-bubble-menu><molat-link-popover id="mine"></molat-link-popover>`,
      controller,
    );
    controller.select(range("p1", 0, 5));
    await settle();

    button(document.querySelector(".molat-bubble-menu-content")!, "Link").click();
    await settle();
    const isEditing = (id: string) => (root.querySelector(`#${id}`) as HTMLElement & { isEditing: boolean }).isEditing;
    expect(isEditing("mine")).toBe(true);
    expect(isEditing("other")).toBe(false);
  });
});
