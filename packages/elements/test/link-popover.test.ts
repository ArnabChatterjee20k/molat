// @vitest-environment happy-dom
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import { normalizeHref, type MolatLinkPopover } from "../src/index.ts";
import { button, cleanup, mount, settle } from "./dom.ts";
import { markAt } from "../src/doc-reading.ts";
import { caret, createTestEditor, paragraph, range } from "./editor.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

afterEach(cleanup);

/** Addresses with a name (and maybe a password) before the host, in the spellings a page reads the same way. */
const namesBeforeHost = [
  "//ada@example.com/a.png",
  "//example.com@other.example/a.png",
  "/\\ada@example.com/a.png",
  "\\/ada@example.com/a.png",
  "\\\\ada@example.com/a.png",
  "https://ada@example.com/a.png",
  "https://ada:secret@example.com",
  "HTTP://ada@example.com/a.png",
  "https://@example.com/a.png",
  "https:ada@example.com/a.png",
  "https:/ada@example.com/a.png",
  "https:\\\\ada@example.com/a.png",
  "https:///ada@example.com/a.png",
  "https://ada&commat;example.com/a.png",
  "https://ada&#64;example.com/a.png",
  "https:/&#9;/ada@example.com/a.png",
];
const nameBeforeHostMessage = "Remove the part before the @. It can hide which site this address goes to.";
const tooLongMessage = "This address is too long. Enter a shorter one.";

describe("normalizeHref", () => {
  test.each([
    ["example.com", "https://example.com"],
    ["  https://example.com/a?b=1 ", "https://example.com/a?b=1"],
    ["http://localhost:3000", "http://localhost:3000"],
    ["localhost:3000/docs", "https://localhost:3000/docs"],
    ["ada@example.com", "mailto:ada@example.com"],
    ["mailto:ada@example.com", "mailto:ada@example.com"],
    ["tel:+15551234", "tel:+15551234"],
    ["tel:5551234", "tel:5551234"],
    ["TEL:5551234", "TEL:5551234"],
    ["/docs/intro", "/docs/intro"],
    ["#section-2", "#section-2"],
    // Protocol-relative: another host, written the way exports and every page will read it.
    ["//example.com/a", "https://example.com/a"],
    ["//example.com", "https://example.com"],
    ["\\\\example.com/a", "https://example.com/a"],
    ["/\\example.com/a", "https://example.com/a"],
    // An "@" past the host, or in an email address, names no one signing in.
    ["https://example.com/@ada", "https://example.com/@ada"],
    ["example.com/@ada", "https://example.com/@ada"],
    ["https://example.com?to=ada@example.com", "https://example.com?to=ada@example.com"],
    ["https://example.com/a#ada@example.com", "https://example.com/a#ada@example.com"],
    ["//example.com/@ada", "https://example.com/@ada"],
    ["/docs/@ada", "/docs/@ada"],
    ["#@ada", "#@ada"],
    ["mailto:ada@example.com?subject=Hi", "mailto:ada@example.com?subject=Hi"],
    ["", ""],
  ])("%j becomes %j", (typed, href) => {
    expect(normalizeHref(typed)).toBe(href);
  });

  test.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "java\tscript:alert(1)",
    "java\u0000script:alert(1)",
    "data:text/html,hi",
    "vbscript:x",
    "ftp://example.com/file",
    "two words",
    // Schemes spelled with character references: a page decodes them, so they count as written decoded.
    "javascript&#58;alert(1)",
    "javascript&#x3A;alert(1)",
    "&#106;avascript:alert(1)",
    "&#x6A;avascript:alert(1)",
    "javascript&colon;alert(1)",
    "data&#58;text/html,hi",
    // Another host only once references are decoded: refused rather than guessed at.
    "/&#47;example.com",
    "&#47;&#47;example.com",
    "/&#9;/example.com",
    "//",
    // Protocol-relative with no host before the port or path, also once references are decoded.
    "//:80",
    "//&#47;example.com",
    "//&#92;example.com",
    "//&#9;/example.com",
    // A name before the host reads as the site but isn't it.
    ...namesBeforeHost,
  ])("refuses %j", (typed) => {
    expect(normalizeHref(typed)).toBeNull();
  });
});

describe("normalizeHref on hostile input", () => {
  // Shapes an email check can backtrack on: many dots or @ with no valid ending.
  const worstCases = (length: number) => [
    "a@" + ".".repeat(length) + "@",
    "a@" + "a.".repeat(length / 2) + "/",
    "a@" + ".".repeat(length) + "/",
    "@".repeat(length),
    "a".repeat(length) + "@",
    "a.".repeat(length / 2) + ":",
    "1".repeat(length) + ":x",
    "https:" + "/".repeat(length),
    "https:" + "\\/".repeat(length / 2) + " ",
    "https://" + "&#47".repeat(length / 4) + "@",
  ];

  test("a few hundred KB of worst case finishes within the time budget, and is refused", () => {
    const inputs = worstCases(300_000);
    for (const input of inputs) normalizeHref(input); // warm-up
    const { ms, value: results } = timeFastest(() => inputs.map((input) => normalizeHref(input)));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(results).toEqual(inputs.map(() => null));
  });

  test("worst cases just under the length cap finish within the time budget", () => {
    // These pass the cap and reach the email check. Twenty rounds take about 100 ms in linear
    // time but several seconds for a check that backtracks quadratically (about 110 ms per
    // dot-run case per round), so a regression fails here even with the cap in place.
    const inputs = worstCases(16_000);
    for (const input of inputs) normalizeHref(input);
    const { ms } = timeFastest(() => {
      for (let round = 0; round < 20; round++) for (const input of inputs) normalizeHref(input);
    });
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  test("a long address under the cap is kept; one over it is refused", () => {
    const path = "a".repeat(16_000);
    expect(normalizeHref(`example.com/${path}`)).toBe(`https://example.com/${path}`);
    expect(normalizeHref(`ada@${"a".repeat(16_000)}.com`)).toBe(`mailto:ada@${"a".repeat(16_000)}.com`);
    expect(normalizeHref(`https://example.com/${"a".repeat(20_000)}`)).toBeNull();
  });
});

function setup(marks?: Parameters<typeof paragraph>[1]) {
  const controller = createTestEditor({
    doc: { blocks: [paragraph("Molat", marks, "p1"), paragraph(" docs", undefined, "p2")] },
    selection: range("p1", 0, 5),
  });
  return { controller };
}

async function mountPopover(controller: ReturnType<typeof setup>["controller"]) {
  const root = await mount(`<molat-link-popover></molat-link-popover>`, controller);
  const element = root.querySelector("molat-link-popover") as MolatLinkPopover;
  const content = document.querySelector(".molat-link-popover-content") as HTMLElement;
  const input = content.querySelector("input")!;
  const submit = () => content.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  return { element, content, input, submit };
}

describe("<molat-link-popover>", () => {
  test("edit() opens it empty for a selection without a link, with only Apply on offer", async () => {
    const { controller } = setup();
    const { element, content, input } = await mountPopover(controller);
    element.edit();
    await settle();
    expect(element.isEditing).toBe(true);
    expect(input.value).toBe("");
    expect(content.hasAttribute("data-has-link")).toBe(false);
    expect(content.querySelector<HTMLAnchorElement>('a[data-action="open"]')!.hidden).toBe(true);
  });

  test("applying a typed address sets the link mark with the full href", async () => {
    const { controller } = setup();
    const { element, input, submit } = await mountPopover(controller);
    element.edit();
    await settle();
    input.value = "molat.dev";
    submit();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "setMark", args: { type: "link", attrs: { href: "https://molat.dev" } } });
    expect(element.isEditing).toBe(false);
    expect(controller.focusCount).toBe(1);
  });

  test("an address with a scheme spelled in character references shows the error and changes nothing", async () => {
    const { controller } = setup();
    const { element, input, submit, content } = await mountPopover(controller);
    element.edit();
    await settle();
    input.value = "javascript&#58;alert(1)";
    submit();
    await settle();
    expect(controller.runs).toEqual([]);
    expect(element.isEditing).toBe(true);
    expect(content.querySelector<HTMLElement>(".molat-link-error")!.hidden).toBe(false);
  });

  test("an address it can't use shows an error and changes nothing", async () => {
    const { controller } = setup();
    const { element, input, submit, content } = await mountPopover(controller);
    element.edit();
    await settle();
    input.value = "javascript:alert(1)";
    submit();
    await settle();
    expect(controller.runs).toEqual([]);
    expect(element.isEditing).toBe(true);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const error = content.querySelector<HTMLElement>(".molat-link-error")!;
    expect(error.hidden).toBe(false);
    expect(input.getAttribute("aria-describedby")).toBe(error.id);

    input.value = "molat.dev";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(error.hidden).toBe(true);
    expect(input.hasAttribute("aria-invalid")).toBe(false);
  });

  test.each(["//example.com@other.example/a", "/\\ada@example.com", "https://ada:secret@example.com", "ada@example.com/a"])("%j shows what to take out, and is applied once it is", async (typed) => {
    const { controller } = setup();
    const { element, input, submit, content } = await mountPopover(controller);
    element.edit();
    await settle();
    input.value = typed;
    submit();
    await settle();
    expect(controller.runs).toEqual([]);
    expect(element.isEditing).toBe(true);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(content.querySelector(".molat-link-error")!.textContent).toBe(nameBeforeHostMessage);
    input.value = "ada@example.com";
    submit();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "setMark", args: { type: "link", attrs: { href: "mailto:ada@example.com" } } });
  });

  test("an address over the length cap says it is too long", async () => {
    const { controller } = setup();
    const { element, input, submit, content } = await mountPopover(controller);
    element.edit();
    await settle();
    input.value = `https://example.com/${"a".repeat(20_000)}`;
    submit();
    await settle();
    expect(controller.runs).toEqual([]);
    expect(content.querySelector(".molat-link-error")!.textContent).toBe(tooLongMessage);
  });

  test("a saved link with a name before its host can still be opened", async () => {
    const { controller } = setup([{ type: "link", attrs: { href: "https://ada@example.com/a" } }]);
    const { element, content } = await mountPopover(controller);
    element.edit();
    await settle();
    const open = content.querySelector<HTMLAnchorElement>('a[data-action="open"]')!;
    expect(open.hidden).toBe(false);
    expect(open.getAttribute("href")).toBe("https://ada@example.com/a");
  });

  test("opens on an existing link with its href, and Open points at it", async () => {
    const { controller } = setup([{ type: "link", attrs: { href: "https://molat.dev/docs" } }]);
    const { element, input, content } = await mountPopover(controller);
    element.edit();
    await settle();
    expect(input.value).toBe("https://molat.dev/docs");
    expect(content.hasAttribute("data-has-link")).toBe(true);
    const open = content.querySelector<HTMLAnchorElement>('a[data-action="open"]')!;
    expect(open.hidden).toBe(false);
    expect(open.getAttribute("href")).toBe("https://molat.dev/docs");
    expect(open.rel).toContain("noopener");
  });

  test("opens empty for words after a link in the same paragraph", async () => {
    const controller = createTestEditor({
      doc: { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "docs", marks: [{ type: "link", attrs: { href: "https://molat.dev" } }] }, { text: " and more" }] }] },
      selection: range("p1", 5, 8),
    });
    const { element, input, content } = await mountPopover(controller);
    element.edit();
    await settle();
    expect(input.value).toBe("");
    expect(content.hasAttribute("data-has-link")).toBe(false);
  });

  describe("with the caret inside a link", () => {
    function caretInLink() {
      const link = { type: "link", attrs: { href: "https://molat.dev" } };
      const controller = createTestEditor({
        doc: { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "Read " }, { text: "the docs", marks: [link] }, { text: " today" }] }] },
        selection: caret("p1", 7),
      });
      const linkOn = (offset: number) => markAt(controller.doc, { blockId: "p1", offset }, "link")?.attrs?.["href"];
      return { controller, linkOn };
    }

    test("Apply changes the whole link", async () => {
      const { controller, linkOn } = caretInLink();
      const { element, input, submit } = await mountPopover(controller);
      element.edit();
      await settle();
      expect(input.value).toBe("https://molat.dev");
      input.value = "molat.dev/guide";
      submit();
      await settle();
      expect([linkOn(5), linkOn(12)]).toEqual(["https://molat.dev/guide", "https://molat.dev/guide"]);
      expect(controller.selection).toEqual(caret("p1", 7));
      expect(linkOn(14)).toBeUndefined();
      expect(element.isEditing).toBe(false);
    });

    test("a caret right after a link still edits it, and text further on doesn't", async () => {
      const { controller } = caretInLink();
      const { element, input } = await mountPopover(controller);
      controller.select(caret("p1", 13));
      element.edit();
      await settle();
      expect(input.value).toBe("https://molat.dev");

      controller.select(caret("p1", 15));
      element.edit();
      await settle();
      expect(input.value).toBe("");
    });

    test("Remove takes off the whole link", async () => {
      const { controller, linkOn } = caretInLink();
      const { element, content } = await mountPopover(controller);
      element.edit();
      await settle();
      button(content, "Remove link").click();
      await settle();
      expect(controller.selection).toEqual(caret("p1", 7));
      expect([linkOn(5), linkOn(12)]).toEqual([undefined, undefined]);
      expect(element.isEditing).toBe(false);
    });

    test("Apply follows the link when someone else edits the block while the popover is open", async () => {
      const { controller } = caretInLink();
      const { element, input, submit } = await mountPopover(controller);
      element.edit();
      await settle();
      // A collaborator types at the start; the caret moves with its text.
      controller.apply({
        ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "Please " }] }],
        actor: { kind: "user", id: "remote" },
        selectionAfter: caret("p1", 14),
        addToHistory: false,
      });
      input.value = "molat.dev/guide";
      submit();
      await settle();
      const hrefOn = (offset: number) => markAt(controller.doc, { blockId: "p1", offset }, "link")?.attrs?.["href"];
      expect([hrefOn(0), hrefOn(11)]).toEqual([undefined, undefined]);
      expect([hrefOn(12), hrefOn(19)]).toEqual(["https://molat.dev/guide", "https://molat.dev/guide"]);
      expect(hrefOn(20)).toBeUndefined();
      expect(controller.selection).toEqual(caret("p1", 14));
    });

    test("if putting the caret back is refused, the caret lands at the link's end", async () => {
      const { controller } = caretInLink();
      const apply = controller.apply.bind(controller);
      controller.apply = (transaction) =>
        transaction.ops.length === 0 && JSON.stringify(transaction.selectionAfter) === JSON.stringify(caret("p1", 7))
          ? { ok: false, error: { code: "refused", message: "refused" } }
          : apply(transaction);
      const { element, input, submit } = await mountPopover(controller);
      element.edit();
      await settle();
      input.value = "molat.dev/guide";
      submit();
      await settle();
      expect(controller.selection).toEqual(caret("p1", 13));
    });

    test("Apply keeps to the link it opened on when someone inserts another link at the caret", async () => {
      const { controller } = caretInLink();
      const { element, input, submit } = await mountPopover(controller);
      controller.select(caret("p1", 13));
      element.edit();
      await settle();
      controller.apply({
        ops: [{ type: "insert_inline", blockId: "p1", offset: 13, inlines: [{ text: "BB", marks: [{ type: "link", attrs: { href: "https://b.example" } }] }] }],
        actor: { kind: "user", id: "remote" },
        selectionAfter: caret("p1", 13),
        addToHistory: false,
      });
      input.value = "molat.dev/guide";
      submit();
      await settle();
      const hrefOn = (offset: number) => markAt(controller.doc, { blockId: "p1", offset }, "link")?.attrs?.["href"];
      expect([hrefOn(5), hrefOn(12)]).toEqual(["https://molat.dev/guide", "https://molat.dev/guide"]);
      expect([hrefOn(13), hrefOn(14)]).toEqual(["https://b.example", "https://b.example"]);
      expect(controller.selection).toEqual(caret("p1", 13));
    });

    test("if the link at the caret is replaced by another, Apply says so and stays open", async () => {
      const { controller } = caretInLink();
      const { element, input, content, submit } = await mountPopover(controller);
      element.edit();
      await settle();
      controller.apply({
        ops: [
          { type: "remove_mark", blockId: "p1", from: 5, to: 13, markType: "link" },
          { type: "add_mark", blockId: "p1", from: 5, to: 13, mark: { type: "link", attrs: { href: "https://b.example" } } },
        ],
        actor: { kind: "agent", id: "helper" },
        addToHistory: false,
      });
      input.value = "molat.dev/guide";
      submit();
      await settle();
      expect(element.isEditing).toBe(true);
      expect(content.querySelector<HTMLElement>(".molat-link-error")!.hidden).toBe(false);
      expect(markAt(controller.doc, { blockId: "p1", offset: 7 }, "link")?.attrs?.["href"]).toBe("https://b.example");
    });

    test("if someone else removes the link while the popover is open, Apply says so and stays open", async () => {
      const { controller } = caretInLink();
      const { element, input, content, submit } = await mountPopover(controller);
      element.edit();
      await settle();
      controller.apply({
        ops: [{ type: "remove_mark", blockId: "p1", from: 5, to: 13, markType: "link" }],
        actor: { kind: "agent", id: "helper" },
        addToHistory: false,
      });
      input.value = "molat.dev/guide";
      submit();
      await settle();
      expect(element.isEditing).toBe(true);
      expect(content.querySelector<HTMLElement>(".molat-link-error")!.hidden).toBe(false);
      expect(markAt(controller.doc, { blockId: "p1", offset: 7 }, "link")).toBeUndefined();
    });

    test("a refused change keeps the popover open with the address and says so", async () => {
      const { controller } = caretInLink();
      controller.refused.add("setMark");
      const { element, input, content, submit } = await mountPopover(controller);
      element.edit();
      await settle();
      input.value = "molat.dev/guide";
      submit();
      await settle();
      expect(element.isEditing).toBe(true);
      expect(input.value).toBe("molat.dev/guide");
      expect(controller.selection).toEqual(caret("p1", 7));
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(content.querySelector<HTMLElement>(".molat-link-error")!.hidden).toBe(false);
    });
  });

  test("changing a link's address keeps its other attrs, like a title", async () => {
    const { controller } = setup([{ type: "link", attrs: { href: "https://molat.dev", title: "Docs home" } }]);
    const { element, input, submit } = await mountPopover(controller);
    element.edit();
    await settle();
    input.value = "molat.dev/guide";
    submit();
    await settle();
    expect(markAt(controller.doc, { blockId: "p1", offset: 0 }, "link")?.attrs).toEqual({ href: "https://molat.dev/guide", title: "Docs home" });
  });

  test("from a caret inside a titled link, Apply keeps the title", async () => {
    const link = { type: "link", attrs: { href: "https://molat.dev", title: "Docs home" } };
    const controller = createTestEditor({
      doc: { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "Read " }, { text: "the docs", marks: [link] }] }] },
      selection: caret("p1", 7),
    });
    const { element, input, submit } = await mountPopover(controller);
    element.edit();
    await settle();
    input.value = "molat.dev/guide";
    submit();
    await settle();
    expect(markAt(controller.doc, { blockId: "p1", offset: 5 }, "link")?.attrs).toEqual({ href: "https://molat.dev/guide", title: "Docs home" });
  });

  test("never offers to open a script link already in the document", async () => {
    const { controller } = setup([{ type: "link", attrs: { href: "javascript:alert(1)" } }]);
    const { element, content } = await mountPopover(controller);
    element.edit();
    await settle();
    const open = content.querySelector<HTMLAnchorElement>('a[data-action="open"]')!;
    expect(open.hidden).toBe(true);
    expect(open.hasAttribute("href")).toBe(false);
  });

  test("Remove takes the link off", async () => {
    const { controller } = setup([{ type: "link", attrs: { href: "https://molat.dev" } }]);
    const { element, content } = await mountPopover(controller);
    element.edit();
    await settle();
    button(content, "Remove link").click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "removeMark", args: { type: "link" } });
    expect(controller.isActive("link")).toBe(false);
    expect(element.isEditing).toBe(false);
  });

  test("clearing the address of an existing link removes it", async () => {
    const { controller } = setup([{ type: "link", attrs: { href: "https://molat.dev" } }]);
    const { element, input, submit } = await mountPopover(controller);
    element.edit();
    await settle();
    input.value = "  ";
    submit();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "removeMark", args: { type: "link" } });
  });

  test("Escape closes it without the exit animation", async () => {
    const { controller } = setup();
    const { element, content } = await mountPopover(controller);
    document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    element.edit();
    await settle();
    expect(content.hasAttribute("data-molat-instant")).toBe(false);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    (element.querySelector("ui-popover") as HTMLElement & { api: { setOpen(open: boolean, options: { reason: string }): boolean } }).api.setOpen(false, {
      reason: "escape-key",
    });
    await settle();
    expect(content.hasAttribute("data-molat-instant")).toBe(true);
  });

  test("opened from the keyboard, it appears without animation", async () => {
    const { controller } = setup();
    const { element, content } = await mountPopover(controller);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    element.edit();
    await settle();
    expect(content.hasAttribute("data-molat-instant")).toBe(true);
  });
});

describe("a press in the text while the link preview shows", () => {
  type Dialog = HTMLElement & { open: boolean };

  /** An editor with the caret in its link and the preview showing, in a dialog that was already open when `isInDialog`. */
  async function preview(isInDialog = false) {
    const root = document.createElement("div");
    root.innerHTML = `<ui-dialog><ui-dialog-content aria-label="Notes"></ui-dialog-content></ui-dialog><button>Elsewhere</button>`;
    document.body.append(root);
    const dialog = root.querySelector("ui-dialog") as Dialog;
    const home = isInDialog ? root.querySelector("ui-dialog-content")! : root;
    if (isInDialog) dialog.open = true;
    await settle();
    const editor = document.createElement("molat-editor");
    editor.doc = { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "Read " }, { text: "the docs", marks: [{ type: "link", attrs: { href: "https://molat.dev" } }] }] }] };
    const links = document.createElement("molat-link-popover");
    home.append(editor, links);
    const controller = editor.controller!;
    links.controller = controller;
    await settle();
    editor.view!.focus();
    controller.apply({ ops: [], actor: controller.actor, selectionAfter: caret("p1", 7) });
    await settle();
    const popover = links.querySelector("ui-popover") as HTMLElement & { open: boolean };
    expect(popover.open).toBe(true);
    const closes: string[] = [];
    popover.addEventListener("openchange", (event) => {
      if (!(event as CustomEvent).detail.value && !event.defaultPrevented) closes.push((event as CustomEvent).detail.reason);
    });
    return { text: editor.view!.dom.querySelector("a")!, elsewhere: root.querySelector("button")!, popover, closes };
  }

  /** One press: ui-sdk reads a mouse press at pointerdown and a tap at the click that follows it. */
  async function press(target: Element, pointerType: "mouse" | "touch") {
    const options = { bubbles: true, composed: true, cancelable: true, pointerType, detail: 1 };
    target.dispatchEvent(new PointerEvent("pointerdown", options));
    target.dispatchEvent(new PointerEvent("pointerup", options));
    // A browser sends the click of a tap in a later task.
    await new Promise((resolve) => setTimeout(resolve, 5));
    target.dispatchEvent(new PointerEvent("click", options));
    await settle();
  }

  test.each([
    ["mouse", false],
    ["mouse", true],
    ["touch", false],
    ["touch", true],
  ] as const)("by %s keeps it open (in an open dialog: %s), and one elsewhere closes it", async (pointerType, isInDialog) => {
    const { text, elsewhere, popover, closes } = await preview(isInDialog);
    await press(text, pointerType);
    expect(closes).toEqual([]);
    expect(popover.open).toBe(true);
    await press(elsewhere, pointerType);
    expect(closes).toEqual(["outside-press"]);
    expect(popover.open).toBe(false);
  });
});

describe("the Link button without a link popover", () => {
  const linkControls = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>("[data-link-control]")];

  test("the toolbar's stays hidden, appears when a popover joins the page, and goes when it leaves", async () => {
    const controller = createTestEditor({ doc: { blocks: [paragraph("Hello", undefined, "p1")] }, selection: range("p1", 0, 5) });
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    expect(linkControls(root).map((control) => control.hidden)).toEqual([true]);

    const popover = document.createElement("molat-link-popover");
    popover.controller = controller;
    root.append(popover);
    await settle();
    expect(linkControls(root).map((control) => control.hidden)).toEqual([false]);
    button(root, "Link").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await settle();
    expect(popover.isEditing).toBe(true);

    popover.remove();
    expect(linkControls(root).map((control) => control.hidden)).toEqual([true]);
  });

  test("a toolbar that names a popover the page doesn't have hides it too", async () => {
    const controller = createTestEditor({ doc: { blocks: [paragraph("Hello")] } });
    const root = await mount(`<molat-toolbar link-popover="missing"></molat-toolbar><molat-link-popover></molat-link-popover>`, controller);
    expect(linkControls(root).map((control) => control.hidden)).toEqual([true]);
  });

  test("the bubble menu hides it with its separator", async () => {
    const controller = createTestEditor({ doc: { blocks: [paragraph("Hello", undefined, "p1")] }, selection: range("p1", 0, 5) });
    await mount(`<molat-bubble-menu></molat-bubble-menu>`, controller);
    const bubble = document.querySelector<HTMLElement>(".molat-bubble-menu-content")!;
    expect(linkControls(bubble).map((control) => control.hidden)).toEqual([true, true]);
  });
});
