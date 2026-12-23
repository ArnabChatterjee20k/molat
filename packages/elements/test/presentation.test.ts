// @vitest-environment happy-dom
import { createEditor, type Block, type Doc, type Editor } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import type { MolatPresentation, SlideChangeDetail } from "../src/index.ts";
import { cleanup, settle } from "./dom.ts";

afterEach(async () => {
  history.replaceState(null, "", location.pathname);
  await cleanup();
});

const h = (id: string, text: string, level = 1): Block => ({ id, type: "heading", attrs: { level }, content: [{ text }] });
const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const hr = (id: string): Block => ({ id, type: "horizontal_rule" });

const deck: Doc = {
  blocks: [h("intro", "Intro"), p("i1", "Hello"), h("plan", "Plan"), p("p1", "Step one"), h("plan-detail", "Details", 2), hr("r1"), p("q", "Questions?")],
};

async function present(doc: Doc = deck, attrs = ""): Promise<{ element: MolatPresentation; editor: Editor; content: HTMLElement }> {
  const editor = createEditor({ doc });
  const root = document.createElement("div");
  root.innerHTML = `<molat-presentation ${attrs}></molat-presentation>`;
  document.body.append(root);
  const element = root.querySelector<MolatPresentation>("molat-presentation")!;
  element.controller = editor;
  await settle();
  content = (element.querySelector<HTMLElement>(".molat-presentation") ?? document.querySelector<HTMLElement>(".molat-presentation"))!;
  return { element, editor, content };
}

// ui-sdk may move open dialog content out of the element (to <body> without top-layer support),
// so tests reach the parts through the content element.
let content!: HTMLElement;
const part = (selector: string) => content.querySelector<HTMLElement>(selector)!;
const slideText = (_element?: MolatPresentation) => part(".molat-slide-body").textContent;
const slideLabel = (_element?: MolatPresentation) => part(".molat-slide").getAttribute("aria-label");
const press = (target: HTMLElement, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.querySelector<HTMLElement>(".molat-stage")!.dispatchEvent(event);
  return event;
};

describe("<molat-presentation>", () => {
  test("splits the document at H1s and rules and shows the first slide when opened", async () => {
    const { element } = await present();
    expect(element.slides.map((s) => s.id)).toEqual(["intro", "plan", "q"]);
    element.open();
    await settle();
    expect(element.isOpen).toBe(true);
    expect(slideText(element)).toBe("IntroHello");
    expect(slideLabel(element)).toBe("Slide 1 of 3: Intro");
    expect(part(".molat-slide").getAttribute("aria-roledescription")).toBe("slide");
    expect(part("[role=status]").textContent).toBe("Slide 1 of 3: Intro");
    expect(part(".molat-slide-counter").textContent).toBe("1 / 3");
  });

  test("a table of contents lists every slide's headings, and a click goes to the slide that has one", async () => {
    const { element } = await present({ blocks: [h("agenda", "Agenda"), { id: "toc", type: "table_of_contents" }, h("plan", "Plan"), { id: "q", type: "blockquote", children: [h("deep", "Deep", 2)] }] });
    element.open();
    await settle();
    const links = [...part(".molat-slide-body").querySelectorAll("a")];
    expect(links.map((link) => link.textContent)).toEqual(["Agenda", "Plan", "Deep"]);
    links[2]!.click();
    await settle();
    expect(slideLabel(element)).toBe("Slide 2 of 2: Plan");
    expect(location.hash).toBe("");
  });

  test("splits a document with one title at its sections, and stays on the same text when a second title makes it split elsewhere", async () => {
    const { element, editor } = await present({ blocks: [h("t", "Report"), h("a", "Sales", 2), h("b", "Costs", 2), h("c", "Plans", 2)] });
    expect(element.slides.map((s) => s.id)).toEqual(["t", "a", "b", "c"]);
    element.open();
    element.goTo("b");
    await settle();
    expect(slideLabel(element)).toBe("Slide 3 of 4: Costs");
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 4, block: h("z", "Appendix") }], actor: { kind: "user", id: "someone" } });
    await settle();
    // The report's slide holds "Costs" now, not the appendix.
    expect(slideLabel(element)).toBe("Slide 1 of 2: Report");
  });

  test("splits at H2 too with heading-level=2", async () => {
    const { element } = await present(deck, 'heading-level="2"');
    expect(element.slides.map((s) => s.id)).toEqual(["intro", "plan", "plan-detail", "q"]);
    element.setAttribute("heading-level", "1");
    expect(element.slides.map((s) => s.id)).toEqual(["intro", "plan", "q"]);
  });

  test("moves with arrows, Space, PageUp/PageDown, Home and End, instantly", async () => {
    const { element, content } = await present();
    element.open();
    const visited: number[] = [];
    element.addEventListener("slidechange", (event) => visited.push((event as CustomEvent<SlideChangeDetail>).detail.index));
    for (const [key, init] of [
      ["ArrowRight", {}],
      ["ArrowLeft", {}],
      [" ", {}],
      ["PageDown", {}],
      ["PageUp", {}],
      [" ", { shiftKey: true }],
      ["End", {}],
      ["Home", {}],
      ["ArrowDown", {}],
      ["ArrowUp", {}],
    ] as const) {
      expect(press(content, key, init).defaultPrevented, key).toBe(true);
    }
    expect(visited).toEqual([1, 0, 1, 2, 1, 0, 2, 0, 1, 0]);
    expect(part(".molat-slide").hasAttribute("data-entering")).toBe(false);
  });

  test("stops at the first and the last slide", async () => {
    const { element, content } = await present();
    element.open();
    press(content, "ArrowLeft");
    expect(element.index).toBe(0);
    press(content, "End");
    press(content, "ArrowRight");
    expect(element.index).toBe(2);
    expect(slideText(element)).toBe("Questions?");
  });

  test("jumps to a slide by number and Enter", async () => {
    const { element, content } = await present();
    element.open();
    press(content, "3");
    expect(element.index).toBe(0);
    press(content, "Enter");
    expect(element.index).toBe(2);
    press(content, "1");
    press(content, "Enter");
    expect(element.index).toBe(0);
    press(content, "9");
    press(content, "9");
    press(content, "Enter");
    expect(element.index).toBe(2);
  });

  test("ignores keys with Ctrl, Cmd or Alt, so browser shortcuts still work", async () => {
    const { element, content } = await present();
    element.open();
    expect(press(content, "ArrowRight", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press(content, "ArrowRight", { metaKey: true }).defaultPrevented).toBe(false);
    expect(element.index).toBe(0);
  });

  test("a click on the right two-thirds goes forward and crossfades; on the left third, back", async () => {
    const { element, content } = await present();
    element.open();
    const stage = content.querySelector<HTMLElement>(".molat-stage")!;
    stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 500, right: 900, bottom: 500, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const click = (x: number) => {
      stage.dispatchEvent(new PointerEvent("pointerdown", { clientX: x, clientY: 100, button: 0, pointerType: "mouse", bubbles: true }));
      stage.dispatchEvent(new PointerEvent("pointerup", { clientX: x, clientY: 100, button: 0, pointerType: "mouse", bubbles: true }));
    };
    click(700);
    expect(element.index).toBe(1);
    expect(part(".molat-slide").hasAttribute("data-entering")).toBe(true);
    click(100);
    expect(element.index).toBe(0);
    press(content, "ArrowRight");
    expect(part(".molat-slide").hasAttribute("data-entering")).toBe(false);
  });

  test("a swipe left shows the next slide and a swipe right the previous one", async () => {
    const { element, content } = await present();
    element.open();
    const stage = content.querySelector<HTMLElement>(".molat-stage")!;
    const swipe = (from: number, to: number) => {
      stage.dispatchEvent(new PointerEvent("pointerdown", { clientX: from, clientY: 200, button: 0, pointerType: "touch", bubbles: true }));
      stage.dispatchEvent(new PointerEvent("pointerup", { clientX: to, clientY: 210, button: 0, pointerType: "touch", bubbles: true }));
    };
    swipe(600, 200);
    expect(element.index).toBe(1);
    swipe(200, 600);
    expect(element.index).toBe(0);
  });

  test("follows collaborators' edits live and stays on the same slide", async () => {
    const { element, editor, content } = await present();
    element.open();
    press(content, "ArrowRight");
    expect(slideLabel(element)).toBe("Slide 2 of 3: Plan");
    // Someone adds a slide before this one and edits this one.
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: h("new", "New first") }], actor: { kind: "user", id: "other" } });
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 8, inlines: [{ text: " and two" }] }], actor: { kind: "user", id: "other" } });
    expect(element.index).toBe(2);
    expect(slideLabel(element)).toBe("Slide 3 of 4: Plan");
    expect(slideText(element)).toContain("Step one and two");
    // Someone removes the slide on screen: the deck stays at its place.
    editor.apply({
      ops: [
        { type: "remove_block", blockId: "plan" },
        { type: "remove_block", blockId: "p1" },
        { type: "remove_block", blockId: "plan-detail" },
      ],
      actor: { kind: "user", id: "other" },
    });
    expect(element.slides.map((s) => s.id)).toEqual(["new", "intro", "q"]);
    expect(element.index).toBe(2);
    expect(slideText(element)).toBe("Questions?");
  });

  test("the overview lists every slide; choosing one shows it, and Escape steps back out first", async () => {
    const { element, content } = await present();
    element.open();
    press(content, "o");
    await settle();
    expect(element.isOverviewOpen).toBe(true);
    const items = [...content.querySelectorAll("ui-listbox-item")];
    expect(items.map((item) => item.textContent)).toEqual(["1Intro", "2Plan", "3Slide 3"]);
    expect(items[0]!.getAttribute("aria-current")).toBe("true");
    (items[1] as HTMLElement).click();
    await settle();
    expect(element.isOverviewOpen).toBe(false);
    expect(element.index).toBe(1);

    press(content, "o");
    await settle();
    content.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(element.isOverviewOpen).toBe(false);
    expect(element.isOpen).toBe(true);
  });

  test("Escape leaves the presentation", async () => {
    const { element, content } = await present();
    element.open();
    await settle();
    let closed = 0;
    element.addEventListener("presentationclose", () => closed++);
    content.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(element.isOpen).toBe(false);
    expect(closed).toBe(1);
  });

  test("with deep-link, the URL names the slide by id and opens it", async () => {
    history.replaceState(null, "", `${location.pathname}#slide=plan`);
    const { element, content } = await present(deck, "deep-link");
    await settle();
    expect(element.isOpen).toBe(true);
    expect(element.index).toBe(1);
    press(content, "ArrowRight");
    expect(location.hash).toBe("#slide=q");
    element.close();
    await settle();
    expect(location.hash).toBe("");
  });

  test("a removed presentation stops following the URL", async () => {
    const { element } = await present(deck, "deep-link");
    element.remove();
    history.replaceState(null, "", `${location.pathname}#slide=plan`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await settle();
    expect(element.isOpen).toBe(false);
    expect(element.index).toBe(0);
  });

  test("without deep-link, the URL is left alone", async () => {
    const { element, content } = await present();
    element.open();
    press(content, "ArrowRight");
    expect(location.hash).toBe("");
  });

  test("themes are a data attribute the variables follow", async () => {
    const { element, content } = await present(deck, 'theme="dark"');
    expect(content.dataset.theme).toBe("dark");
    element.setAttribute("theme", "light");
    expect(content.dataset.theme).toBe("light");
  });

  test("leaves the slide's text selectable: nothing in it is editable", async () => {
    const { element } = await present();
    element.open();
    expect(content.querySelector("[contenteditable=true]")).toBeNull();
  });
  test("an edit while the overview is open keeps the overview and its focus", async () => {
    const { element, editor, content } = await present();
    element.open();
    press(content, "o");
    await settle();
    const items = () => [...content.querySelectorAll<HTMLElement>("ui-listbox-item")];
    const before = items();
    before[2]!.focus();
    // An edit inside a slide changes no title: the overview is left as it is.
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 8, inlines: [{ text: " and two" }] }], actor: { kind: "user", id: "other" } });
    await settle();
    expect(items()).toEqual(before);
    expect(document.activeElement).toBe(before[2]);
    // A new slide rebuilds it, and focus stays on the same slide.
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: h("new", "New first") }], actor: { kind: "user", id: "other" } });
    await settle();
    expect(items().map((item) => item.textContent)).toEqual(["1New first", "2Intro", "3Plan", "4Slide 4"]);
    expect(document.activeElement?.getAttribute("value")).toBe("q");
    expect(items()[1]!.getAttribute("aria-current")).toBe("true");
  });

  test("when the slide on screen is removed, the one in its place is announced, with via edit", async () => {
    const { element, editor, content } = await present(deck, "deep-link");
    element.open();
    press(content, "ArrowRight");
    const changes: SlideChangeDetail[] = [];
    element.addEventListener("slidechange", (event) => changes.push((event as CustomEvent<SlideChangeDetail>).detail));
    editor.apply({ ops: [{ type: "remove_block", blockId: "plan" }, { type: "remove_block", blockId: "p1" }, { type: "remove_block", blockId: "plan-detail" }], actor: { kind: "user", id: "other" } });
    expect(element.index).toBe(1);
    expect(changes.map((c) => [c.index, c.slide.id, c.via])).toEqual([[1, "q", "edit"]]);
    expect(location.hash).toBe("#slide=q");
    expect(part("[role=status]").textContent).toBe("Slide 2 of 2");
  });

  test("edits while closed fire no slidechange", async () => {
    const { element, editor } = await present();
    let changes = 0;
    element.addEventListener("slidechange", () => changes++);
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: h("new", "New first") }], actor: { kind: "user", id: "other" } });
    editor.apply({ ops: [{ type: "remove_block", blockId: "new" }, { type: "remove_block", blockId: "intro" }, { type: "remove_block", blockId: "i1" }], actor: { kind: "user", id: "other" } });
    expect(changes).toBe(0);
  });

  test("slidechange says how the change came about", async () => {
    const { element, content } = await present();
    element.open();
    const via: string[] = [];
    element.addEventListener("slidechange", (event) => via.push((event as CustomEvent<SlideChangeDetail>).detail.via));
    press(content, "ArrowRight");
    element.goTo(2);
    expect(via).toEqual(["key", "api"]);
  });

  test("Enter and Space on a link in a slide are left to the link", async () => {
    const linked: Doc = { blocks: [h("a", "A"), { id: "pa", type: "paragraph", content: [{ text: "docs", marks: [{ type: "link", attrs: { href: "https://example.com/" } }] }] }, h("b", "B")] };
    const { element, content } = await present(linked);
    element.open();
    await settle();
    const link = content.querySelector<HTMLAnchorElement>(".molat-slide-body a[href]")!;
    expect(link).not.toBeNull();
    for (const key of ["Enter", " "]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      expect(event.defaultPrevented, key).toBe(false);
    }
    expect(element.index).toBe(0);
  });

  test("O closes the overview even when a slide title starts with O", async () => {
    const outlined: Doc = { blocks: [h("a", "Agenda"), h("o", "Outline"), h("b", "Objectives")] };
    const { element, content } = await present(outlined);
    element.open();
    press(content, "o");
    await settle();
    const item = content.querySelector<HTMLElement>("ui-listbox-item")!;
    item.focus();
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "o", bubbles: true, cancelable: true }));
    await settle();
    expect(element.isOverviewOpen).toBe(false);
    expect(element.index).toBe(0);
  });

  test("the click crossfade doesn't replay when the overview opens or closes", async () => {
    const { element, content } = await present();
    element.open();
    const stage = content.querySelector<HTMLElement>(".molat-stage")!;
    stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 500, right: 900, bottom: 500, x: 0, y: 0, toJSON() {} }) as DOMRect;
    stage.dispatchEvent(new PointerEvent("pointerdown", { clientX: 700, clientY: 100, button: 0, pointerType: "mouse", bubbles: true }));
    stage.dispatchEvent(new PointerEvent("pointerup", { clientX: 700, clientY: 100, button: 0, pointerType: "mouse", bubbles: true }));
    expect(part(".molat-slide").hasAttribute("data-entering")).toBe(true);
    press(content, "o");
    await settle();
    element.hideOverview();
    expect(part(".molat-slide").hasAttribute("data-entering")).toBe(false);
  });

  test("watches the slide's content for size changes, so late images are fitted again", async () => {
    const observed: Element[] = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe(target: Element) {
        observed.push(target);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      await present();
      expect(observed).toContain(part(".molat-slide-body"));
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  test("leaving full screen from the overview closes only the overview", async () => {
    let fullscreenElement: Element | null = null;
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => true });
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => fullscreenElement });
    try {
      const { element, content } = await present(deck, "fullscreen");
      content.requestFullscreen = () => {
        fullscreenElement = content;
        return Promise.resolve();
      };
      element.open();
      await settle();
      press(content, "o");
      await settle();
      // The browser takes Escape to leave full screen; the page sees only fullscreenchange.
      fullscreenElement = null;
      document.dispatchEvent(new Event("fullscreenchange"));
      await settle();
      expect(element.isOverviewOpen).toBe(false);
      expect(element.isOpen).toBe(true);
    } finally {
      delete (document as { fullscreenEnabled?: boolean }).fullscreenEnabled;
      delete (document as { fullscreenElement?: Element | null }).fullscreenElement;
    }
  });
});
