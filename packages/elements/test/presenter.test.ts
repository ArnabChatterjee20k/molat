// @vitest-environment happy-dom
import { createEditor, createSchema, type Block, type Doc, type Editor } from "@molat/engine";
import { withSpeakerNotes } from "@molat/present";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import { formatElapsed, type MolatPresentation, type MolatPresenter } from "../src/index.ts";
import { encodePresenterMessage, presenterChannelName, readPresenterMessage } from "../src/presenter-channel.ts";
import { installStubChannel, postFromElsewhere, StubChannel } from "./broadcast-channel.ts";
import { cleanup, settle } from "./dom.ts";

const h = (id: string, text: string): Block => ({ id, type: "heading", attrs: { level: 1 }, content: [{ text }] });
const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const notes = (id: string, text: string): Block => ({ id, type: "notes", children: [p(`${id}-p`, text)] });

const deck: Doc = { blocks: [h("intro", "Intro"), p("i1", "Hello"), notes("n1", "Smile"), h("plan", "Plan"), p("p1", "Step one"), h("end", "Thanks")] };
const schema = createSchema(withSpeakerNotes());
const CHANNEL = presenterChannelName("talk");

let restoreChannel: () => void;
beforeEach(() => {
  restoreChannel = installStubChannel();
});
afterEach(async () => {
  vi.useRealTimers();
  await cleanup();
  restoreChannel();
});

async function mountElement<T extends HTMLElement>(html: string, doc: Doc = deck): Promise<{ element: T; editor: Editor }> {
  const editor = createEditor({ schema, doc });
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  const element = root.firstElementChild as T & { controller: Editor };
  element.controller = editor;
  await settle();
  return { element, editor };
}

const presenterPart = (element: HTMLElement, selector: string) => element.querySelector<HTMLElement>(selector)!;

describe("readPresenterMessage", () => {
  test("reads the three message types", () => {
    expect(readPresenterMessage({ v: 1, type: "hello" })).toEqual({ type: "hello" });
    expect(readPresenterMessage({ v: 1, type: "go", id: "plan" })).toEqual({ type: "go", id: "plan" });
    expect(readPresenterMessage({ v: 1, type: "slide", id: "plan", index: 1, isOpen: true })).toEqual({ type: "slide", id: "plan", index: 1, isOpen: true });
    expect(readPresenterMessage({ v: 1, type: "slide", id: null, index: 0, isOpen: false })).toEqual({ type: "slide", id: null, index: 0, isOpen: false });
    expect(readPresenterMessage(encodePresenterMessage({ type: "go", id: "x" }))).toEqual({ type: "go", id: "x" });
  });

  test("drops anything else", () => {
    const inherited = Object.create({ v: 1, type: "hello" });
    const hostile: unknown[] = [
      null,
      undefined,
      "hello",
      42,
      [],
      [1, "hello"],
      {},
      { type: "hello" },
      { v: 2, type: "hello" },
      { v: "1", type: "hello" },
      { v: 1, type: "constructor" },
      { v: 1, type: "__proto__" },
      { v: 1, type: "slide", id: "a", index: 0, isOpen: true, declined: "" },
      { v: 1, type: "slide", id: "a", index: 0, isOpen: true, declined: 7 },
      { v: 1, type: "toString" },
      JSON.parse('{"__proto__": {"v": 1, "type": "hello"}}'),
      inherited,
      { v: 1, type: "go" },
      { v: 1, type: "go", id: "" },
      { v: 1, type: "go", id: 7 },
      { v: 1, type: "go", id: { toString: () => "x" } },
      { v: 1, type: "go", id: "x".repeat(513) },
      { v: 1, type: "slide", id: "a", index: -1, isOpen: true },
      { v: 1, type: "slide", id: "a", index: 1.5, isOpen: true },
      { v: 1, type: "slide", id: "a", index: Number.NaN, isOpen: true },
      { v: 1, type: "slide", id: "a", index: 1e9, isOpen: true },
      { v: 1, type: "slide", id: "a", index: "1", isOpen: true },
      { v: 1, type: "slide", id: "a", index: 1, isOpen: "yes" },
      { v: 1, type: "slide", id: 3, index: 1, isOpen: true },
    ];
    for (const data of hostile) expect(readPresenterMessage(data), JSON.stringify(data) ?? String(data)).toBeNull();
  });

  test("reads the id of a declined go", () => {
    expect(readPresenterMessage({ v: 1, type: "slide", id: "a", index: 0, isOpen: true, declined: "b" })).toEqual({ type: "slide", id: "a", index: 0, isOpen: true, declined: "b" });
  });

  test("keeps only the fields it knows", () => {
    const message = readPresenterMessage({ v: 1, type: "go", id: "a", extra: "x", __proto__: { polluted: true } });
    expect(message).toEqual({ type: "go", id: "a" });
    expect(Object.keys(message!)).toEqual(["type", "id"]);
  });
});

describe("formatElapsed", () => {
  test("m:ss, then h:mm:ss from an hour on", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(999)).toBe("0:00");
    expect(formatElapsed(59_999)).toBe("0:59");
    expect(formatElapsed(65_000)).toBe("1:05");
    expect(formatElapsed(3_599_000)).toBe("59:59");
    expect(formatElapsed(3_600_000)).toBe("1:00:00");
    expect(formatElapsed(3_725_000)).toBe("1:02:05");
  });

  test("negative or non-finite time reads as zero", () => {
    expect(formatElapsed(-5000)).toBe("0:00");
    expect(formatElapsed(Number.NaN)).toBe("0:00");
    expect(formatElapsed(Number.POSITIVE_INFINITY)).toBe("0:00");
  });
});

describe("<molat-presenter>", () => {
  test("a line of a table of contents goes to its slide", async () => {
    const { element } = await mountElement<MolatPresenter>("<molat-presenter></molat-presenter>", { blocks: [h("agenda", "Agenda"), { id: "toc", type: "table_of_contents" }, h("plan", "Plan"), h("end", "End")] });
    const link = [...element.querySelectorAll<HTMLElement>(".molat-presenter-current-slide .molat-slide-body a")].find((each) => each.textContent === "End")!;
    link.click();
    expect(presenterPart(element, ".molat-presenter-position").textContent).toBe("Slide 3 of 3: End");
    expect(location.hash).toBe("");
  });

  test("shows the current and next slide and the current slide's notes", async () => {
    const { element } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    expect(presenterPart(element, ".molat-presenter-position").textContent).toBe("Slide 1 of 3: Intro");
    expect(presenterPart(element, ".molat-presenter-current-slide .molat-slide-body").textContent).toBe("IntroHello");
    expect(presenterPart(element, ".molat-presenter-next-slide .molat-slide-body").textContent).toBe("PlanStep one");
    expect(presenterPart(element, ".molat-presenter-notes-body").textContent).toBe("Smile");
    expect(presenterPart(element, ".molat-presenter-notes .molat-presenter-empty").hidden).toBe(true);
    element.goTo("end");
    expect(presenterPart(element, ".molat-presenter-notes .molat-presenter-empty").hidden).toBe(false);
    expect(presenterPart(element, ".molat-presenter-next-slide .molat-slide").hidden).toBe(true);
    expect(presenterPart(element, ".molat-presenter-next-slide .molat-presenter-empty").hidden).toBe(false);
  });

  test("the audience screen is unknown until the deck answers", async () => {
    const { element } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    expect(element.audience).toBe("unknown");
    expect(presenterPart(element, ".molat-presenter-audience").textContent).toBe("Audience screen: not connected");
  });

  test("follows the deck and drives it, by slide id", async () => {
    const { element: presentation } = await mountElement<MolatPresentation>('<molat-presentation presenter-channel="talk"></molat-presentation>');
    const { element: presenter } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    await settle();
    // hello → the deck says where it is: closed.
    expect(presenter.audience).toBe("closed");
    expect(presenter.isTimerRunning).toBe(false);

    presentation.open();
    await settle();
    expect(presenter.audience).toBe("showing");
    expect(presenter.isTimerRunning).toBe(true);

    presentation.next("key");
    await settle();
    expect(presenter.index).toBe(1);

    presenter.next();
    await settle();
    expect(presentation.index).toBe(2);
    presenter.previous();
    await settle();
    expect(presentation.index).toBe(1);

    presentation.close();
    await settle();
    expect(presenter.audience).toBe("closed");
    // While the deck is closed, the presenter doesn't move it.
    presenter.goTo(0);
    await settle();
    expect(presentation.index).toBe(1);
  });

  test("a removed deck tells the presenter it is gone", async () => {
    const { element: presentation } = await mountElement<MolatPresentation>('<molat-presentation presenter-channel="talk"></molat-presentation>');
    const { element: presenter } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    presentation.open();
    await settle();
    expect(presenter.audience).toBe("showing");
    presentation.remove();
    await settle();
    expect(presenter.audience).toBe("closed");
  });

  test("a move made here holds for a second against older news from the deck", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const { element } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    postFromElsewhere(CHANNEL, encodePresenterMessage({ type: "slide", id: "intro", index: 0, isOpen: true }));
    await settle();
    element.next();
    expect(element.index).toBe(1);
    // The deck's answer to an earlier move arrives after ours: it is ignored.
    postFromElsewhere(CHANNEL, encodePresenterMessage({ type: "slide", id: "intro", index: 0, isOpen: true }));
    await settle();
    expect(element.index).toBe(1);
    // The deck confirms; then later news is followed again.
    postFromElsewhere(CHANNEL, encodePresenterMessage({ type: "slide", id: "plan", index: 1, isOpen: true }));
    await settle();
    postFromElsewhere(CHANNEL, encodePresenterMessage({ type: "slide", id: "end", index: 2, isOpen: true }));
    await settle();
    expect(element.index).toBe(2);
    // An unconfirmed move gives way after a second.
    element.goTo(0);
    vi.advanceTimersByTime(1001);
    postFromElsewhere(CHANNEL, encodePresenterMessage({ type: "slide", id: "plan", index: 1, isOpen: true }));
    await settle();
    expect(element.index).toBe(1);
  });

  test("ignores messages it can't read and decks on other channels", async () => {
    const { element } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    postFromElsewhere(CHANNEL, { v: 1, type: "slide", id: "plan", index: 1, isOpen: "yes" });
    postFromElsewhere(CHANNEL, "slide plan");
    postFromElsewhere(presenterChannelName("other"), encodePresenterMessage({ type: "slide", id: "plan", index: 1, isOpen: true }));
    await settle();
    expect(element.index).toBe(0);
    expect(element.audience).toBe("unknown");
    // An id it doesn't know falls back to the index, clamped to the deck.
    postFromElsewhere(CHANNEL, encodePresenterMessage({ type: "slide", id: "gone", index: 999, isOpen: true }));
    await settle();
    expect(element.index).toBe(2);
  });

  test("the timer starts, pauses, resumes and resets", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const { element } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    const clock = presenterPart(element, ".molat-presenter-clock");
    const toggle = presenterPart(element, '[data-timer="toggle"]');
    expect(clock.textContent).toBe("0:00");
    expect(toggle.textContent).toBe("Start");
    toggle.click();
    vi.advanceTimersByTime(65_000);
    expect(clock.textContent).toBe("1:05");
    expect(toggle.textContent).toBe("Pause");
    toggle.click();
    vi.advanceTimersByTime(30_000);
    expect(clock.textContent).toBe("1:05");
    expect(toggle.textContent).toBe("Resume");
    presenterPart(element, '[data-timer="reset"]').click();
    expect(clock.textContent).toBe("0:00");
    expect(toggle.textContent).toBe("Start");
  });

  test("the first move starts the timer", async () => {
    const { element } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    expect(element.isTimerRunning).toBe(false);
    element.next();
    expect(element.isTimerRunning).toBe(true);
  });

  test("slide keys work page-wide, but not on its buttons", async () => {
    const { element } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    const press = (target: EventTarget, key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    };
    expect(press(document.body, "ArrowRight").defaultPrevented).toBe(true);
    expect(element.index).toBe(1);
    expect(press(document.body, "End").defaultPrevented).toBe(true);
    expect(element.index).toBe(2);
    expect(press(presenterPart(element, '[data-step="previous"]'), "Enter").defaultPrevented).toBe(false);
    expect(element.index).toBe(2);
    expect(press(document.body, "ArrowRight").defaultPrevented).toBe(true);
    expect(element.index).toBe(2);
  });

  test("clicker keys still move the deck after a button was clicked; Enter and Space stay with the button", async () => {
    const { element } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    const press = (target: EventTarget, key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    };
    const button = presenterPart(element, '[data-timer="toggle"]');
    button.focus();
    expect(press(button, "ArrowRight").defaultPrevented).toBe(true);
    expect(element.index).toBe(1);
    expect(press(button, "PageDown").defaultPrevented).toBe(true);
    expect(element.index).toBe(2);
    expect(press(button, "Enter").defaultPrevented).toBe(false);
    expect(press(button, " ").defaultPrevented).toBe(false);
    expect(element.index).toBe(2);
  });

  test("removing or renaming the deck's channel tells the presenter", async () => {
    const { element: presentation } = await mountElement<MolatPresentation>('<molat-presentation presenter-channel="talk"></molat-presentation>');
    const { element: presenter } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    presentation.open();
    await settle();
    expect(presenter.audience).toBe("showing");
    presentation.removeAttribute("presenter-channel");
    await settle();
    expect(presenter.audience).toBe("closed");

    presentation.setAttribute("presenter-channel", "talk");
    await settle();
    expect(presenter.audience).toBe("showing");
    presentation.setAttribute("presenter-channel", "other");
    await settle();
    expect(presenter.audience).toBe("closed");
  });

  test("the audience window going away tells the presenter", async () => {
    const { element: presentation } = await mountElement<MolatPresentation>('<molat-presentation presenter-channel="talk"></molat-presentation>');
    const { element: presenter } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    presentation.open();
    await settle();
    expect(presenter.audience).toBe("showing");
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(presenter.audience).toBe("closed");
  });

  test("the audience window coming back from the back/forward cache tells the presenter where the deck is", async () => {
    const { element: presentation } = await mountElement<MolatPresentation>('<molat-presentation presenter-channel="talk"></molat-presentation>');
    const { element: presenter } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    presentation.open(1);
    await settle();
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(presenter.audience).toBe("closed");
    // What the deck posts; the presenter's own messages are left out.
    const heard: unknown[] = [];
    const listener = new StubChannel(CHANNEL);
    listener.onmessage = (event) => {
      const message = readPresenterMessage(event.data);
      if (message?.type === "slide") heard.push(message);
    };
    // A first load is not a restore: nothing is posted.
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    await settle();
    expect(heard).toEqual([]);
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await settle();
    expect(heard).toEqual([{ type: "slide", id: "plan", index: 1, isOpen: true }]);
    expect(presenter.audience).toBe("showing");
  });

  test("a go the deck can't follow is answered with where the deck is", async () => {
    const { element: presentation } = await mountElement<MolatPresentation>('<molat-presentation presenter-channel="talk"></molat-presentation>');
    const heard: unknown[] = [];
    const listener = new StubChannel(CHANNEL);
    listener.onmessage = (event) => heard.push(readPresenterMessage(event.data));
    presentation.open(1);
    await settle();
    heard.length = 0;
    listener.postMessage(encodePresenterMessage({ type: "go", id: "gone" }));
    await settle();
    expect(heard).toEqual([{ type: "slide", id: "plan", index: 1, isOpen: true, declined: "gone" }]);
    heard.length = 0;
    // Already there: still an answer, so the presenter's pending move settles.
    listener.postMessage(encodePresenterMessage({ type: "go", id: "plan" }));
    await settle();
    expect(heard).toEqual([{ type: "slide", id: "plan", index: 1, isOpen: true }]);
    heard.length = 0;
    presentation.close();
    await settle();
    heard.length = 0;
    listener.postMessage(encodePresenterMessage({ type: "go", id: "end" }));
    await settle();
    expect(heard).toEqual([{ type: "slide", id: "plan", index: 1, isOpen: false, declined: "end" }]);
    listener.close();
  });

  test("a presenter whose move the deck declined goes back to where the deck is", async () => {
    const { element: presentation, editor } = await mountElement<MolatPresentation>('<molat-presentation presenter-channel="talk"></molat-presentation>');
    // The presenter reads a document with a slide the deck doesn't have.
    const { element: presenter } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>', { blocks: [...deck.blocks, h("extra", "Extra")] });
    void editor;
    presentation.open(2);
    await settle();
    expect(presenter.index).toBe(2);
    presenter.goTo("extra");
    await settle();
    expect(presentation.index).toBe(2);
    expect(presenter.index).toBe(2);
  });

  test("notes-type names the speaker-notes block, which the deck never shows", async () => {
    const speakerSchema = createSchema(withSpeakerNotes(undefined, "speaker"));
    const doc: Doc = { blocks: [h("intro", "Intro"), p("i1", "Hello"), { id: "s1", type: "speaker", children: [p("s1-p", "Secret")] }] };
    const editor = createEditor({ schema: speakerSchema, doc });
    const root = document.createElement("div");
    root.innerHTML = '<molat-presentation notes-type="speaker"></molat-presentation><molat-presenter notes-type="speaker"></molat-presenter>';
    document.body.append(root);
    const presentation = root.children[0] as MolatPresentation & { controller: Editor };
    const presenter = root.children[1] as MolatPresenter & { controller: Editor };
    presentation.controller = editor;
    presenter.controller = editor;
    await settle();
    presentation.open();
    await settle();
    expect(presentation.slides[0]!.body.map((block) => block.id)).toEqual(["i1"]);
    expect(document.querySelector(".molat-presentation .molat-slide-body")!.textContent).toBe("IntroHello");
    expect(presenterPart(presenter, ".molat-presenter-notes-body").textContent).toBe("Secret");
  });

  test("a removed presenter stops listening and stops its clock", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const { element } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
    element.startTimer();
    element.remove();
    expect(vi.getTimerCount()).toBe(0);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(element.index).toBe(0);
  });
  test("watches the slides' content for size changes, so late images are fitted again", async () => {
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
      const { element } = await mountElement<MolatPresenter>('<molat-presenter channel="talk"></molat-presenter>');
      for (const frame of ["current-slide", "next-slide"]) {
        expect(observed).toContain(presenterPart(element, `.molat-presenter-${frame} .molat-slide-body`));
      }
    } finally {
      globalThis.ResizeObserver = original;
    }
  });
});
