// @vitest-environment happy-dom
// Comment threads: the popover, the panel, the toolbar button and Mod+Alt+M, on the real engine and the memory backend's store.
import { createMemoryBackend } from "@molat/backend/memory";
import { BackendError, type CommentStore } from "@molat/backend";
import { createEditor, findCommentThreads, type Doc } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import { documentThreads } from "../src/comment-threads.ts";
import type { MolatCommentPanel, MolatCommentPopover, MolatEditor } from "../src/index.ts";
import { button, cleanup, mount, settle } from "./dom.ts";
import { caret, createTestEditor, range, type TestEditor } from "./editor.ts";

afterEach(async () => {
  await cleanup();
  document.head.querySelectorAll("style[data-molat-resolved-threads]").forEach((style) => style.remove());
});

/** Waits until `check` stops throwing; it may be async, for reads from the store. */
async function until(check: () => Promise<void> | void, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() - start > timeoutMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

const documentId = "doc-1";
const writer = { kind: "user", id: "ana" } as const;

/** One paragraph "Hello brave world" with the first thread on "brave", and "Second block" with the second thread on "Second". */
function commentedDoc(first?: string, second?: string): Doc {
  const on = (thread?: string) => (thread ? [{ type: "comment", attrs: { thread } }] : undefined);
  return {
    blocks: [
      { id: "p1", type: "paragraph", content: [{ text: "Hello " }, { text: "brave", ...(on(first) ? { marks: on(first)! } : {}) }, { text: " world" }] },
      { id: "p2", type: "paragraph", content: [{ text: "Second", ...(on(second) ? { marks: on(second)! } : {}) }, { text: " block" }] },
    ],
  };
}

function storeFor(options?: Parameters<typeof createMemoryBackend>[0], actor: { kind: "user"; id: string } = writer): CommentStore {
  return createMemoryBackend(options).backend({ actor }).comments!;
}

async function mountComments(controller: TestEditor, store: CommentStore | null, markup = "") {
  const root = await mount(`<molat-comment-popover></molat-comment-popover><molat-comment-panel></molat-comment-panel>${markup}`, controller);
  const popover = root.querySelector<MolatCommentPopover>("molat-comment-popover")!;
  const panel = root.querySelector<MolatCommentPanel>("molat-comment-panel")!;
  if (store) {
    popover.store = panel.store = store;
    popover.documentId = panel.documentId = documentId;
  }
  await settle();
  return { root, popover, panel };
}

const content = () => document.querySelector<HTMLElement>(".molat-comment-popover-content")!;
const composeForm = () => content().querySelector<HTMLFormElement>("form[data-compose]")!;
const submitForm = (form: Element) => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
const replyInput = () => content().querySelector<HTMLTextAreaElement>(".molat-comment-thread textarea")!;
const replyForm = () => replyInput().closest("form")!;
/** The line on the first shown thread itself: loading, why that failed, or that its words are gone. Null when there is none. */
const status = () => content().querySelector<HTMLElement>(".molat-comment-threads > :first-child .molat-comment-status:not([hidden])")?.textContent ?? null;
const bodies = () => [...content().querySelectorAll(".molat-comment-body")].map((body) => body.textContent);
const visibleError = (scope: Element) => [...scope.querySelectorAll<HTMLElement>(".molat-comment-error")].find((error) => !error.hidden);
const items = (panel: Element, list: "open" | "resolved") => [...panel.querySelectorAll<HTMLElement>(`ol[data-${list}] > li button`)];
const escape = (root: Element) =>
  (root.querySelector("ui-popover") as HTMLElement & { api: { setOpen(open: boolean, options: { reason: string }): boolean } }).api.setOpen(false, { reason: "escape-key" });

/** A thread started on "brave" through the store, and an editor whose text carries it. */
async function threadOnBrave(store: CommentStore, body = "Is this the right word?") {
  const thread = await store.create(documentId, { quote: "brave", blockId: "p1" }, body);
  const controller = createTestEditor({ doc: commentedDoc(thread.id), selection: caret("p1", 0) });
  return { thread, controller };
}

describe("starting a thread", () => {
  test("Comment on selected words creates the thread from the quoted words, then puts its mark on them", async () => {
    const store = storeFor();
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, store);

    expect(popover.compose()).toBe(true);
    await settle();
    expect(popover.isComposing).toBe(true);
    composeForm().querySelector("textarea")!.value = "Is this the right word?";
    submitForm(composeForm());

    await until(() => expect(findCommentThreads(controller.doc)).toHaveLength(1));
    const [thread] = await store.list(documentId);
    expect(thread!.anchor).toEqual({ quote: "brave", blockId: "p1" });
    expect(thread!.comments.map((comment) => comment.body)).toEqual(["Is this the right word?"]);
    expect(findCommentThreads(controller.doc)[0]).toEqual({ thread: thread!.id, ranges: [{ blockId: "p1", from: 6, to: 11 }] });
    expect(controller.runs.at(-1)).toEqual({ command: "addComment", args: { thread: thread!.id } });
    expect(popover.isOpen).toBe(false);
    // The person is back in the text, after the words and with nothing selected: the next key adds, never replaces.
    expect(controller.focusCount).toBe(1);
    expect(controller.selection).toEqual(caret("p1", 11));
  });

  test("an empty comment is refused before anything is stored", async () => {
    const store = storeFor();
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, store);
    popover.compose();
    await settle();
    composeForm().querySelector("textarea")!.value = "   ";
    submitForm(composeForm());
    await settle();
    expect(visibleError(composeForm())?.textContent).toBe("Write a comment first.");
    expect(await store.list(documentId)).toEqual([]);
    expect(controller.runs).toEqual([]);
  });

  test("a caret has nothing to comment on: no form opens", async () => {
    const controller = createTestEditor({ doc: commentedDoc(), selection: caret("p1", 8) });
    const { popover } = await mountComments(controller, storeFor());
    expect(popover.compose()).toBe(false);
    expect(popover.start()).toBe(false);
    await settle();
    expect(popover.isOpen).toBe(false);
  });

  test("without a store there is nothing to start", async () => {
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, null);
    expect(popover.isAvailable).toBe(false);
    expect(popover.compose()).toBe(false);
    expect(popover.start()).toBe(false);
  });

  test("the thread's mark is not an undo step: undo never takes a comment off the words", async () => {
    const store = storeFor();
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, store);
    popover.compose();
    await settle();
    composeForm().querySelector("textarea")!.value = "Why?";
    submitForm(composeForm());
    await until(() => expect(findCommentThreads(controller.doc)).toHaveLength(1));
    expect(controller.can("undo")).toBe(false);
  });
});

/** A store whose `create` waits until `release()`, so a test can edit the document while the request is in flight. */
function slowStore(): { store: CommentStore; release: () => void } {
  const real = storeFor();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const store: CommentStore = {
    ...real,
    list: real.list.bind(real),
    get: real.get.bind(real),
    reply: real.reply.bind(real),
    resolve: real.resolve.bind(real),
    create: async (...args) => {
      const created = await real.create(...args);
      await gate;
      return created;
    },
  };
  return { store, release };
}

const ben = { kind: "user", id: "ben" } as const;
const editedBy = (controller: TestEditor, ops: Parameters<TestEditor["apply"]>[0]["ops"]) => controller.apply({ ops, actor: ben, addToHistory: false });

describe("words that move while a comment is written", () => {
  test("an edit by someone else earlier in the paragraph moves the mark with the words", async () => {
    const store = storeFor();
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, store);
    popover.compose();
    await settle();
    composeForm().querySelector("textarea")!.value = "Is this the right word?";

    expect(editedBy(controller, [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "Oh, " }] }]).ok).toBe(true);
    await settle();
    expect(popover.isComposing).toBe(true);
    submitForm(composeForm());

    await until(() => expect(findCommentThreads(controller.doc)).toHaveLength(1));
    const [thread] = await store.list(documentId);
    expect(findCommentThreads(controller.doc)[0]).toEqual({ thread: thread!.id, ranges: [{ blockId: "p1", from: 10, to: 15 }] });
    expect(thread!.anchor.quote).toBe("brave");
  });

  test("an edit that arrives while the request is in flight moves the mark too", async () => {
    const { store, release } = slowStore();
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, store);
    popover.compose();
    await settle();
    composeForm().querySelector("textarea")!.value = "Why?";
    submitForm(composeForm());
    editedBy(controller, [{ type: "insert_inline", blockId: "p1", offset: 2, inlines: [{ text: "XX" }] }]);
    release();

    await until(() => expect(findCommentThreads(controller.doc)).toHaveLength(1));
    expect(findCommentThreads(controller.doc)[0]!.ranges).toEqual([{ blockId: "p1", from: 8, to: 13 }]);
  });

  test.each([
    ["chosen forwards", range("p1", 6, 11)],
    ["chosen backwards", range("p1", 11, 6)],
  ])("text typed right after or right before the words stays outside the thread (%s)", async (_, selection) => {
    const store = storeFor();
    const controller = createTestEditor({ doc: commentedDoc(), selection });
    const { popover } = await mountComments(controller, store);
    popover.compose();
    await settle();
    composeForm().querySelector("textarea")!.value = "Why?";

    editedBy(controller, [{ type: "insert_inline", blockId: "p1", offset: 11, inlines: [{ text: "st" }] }]);
    editedBy(controller, [{ type: "insert_inline", blockId: "p1", offset: 6, inlines: [{ text: "so " }] }]);
    await settle();
    submitForm(composeForm());

    await until(() => expect(findCommentThreads(controller.doc)).toHaveLength(1));
    expect(findCommentThreads(controller.doc)[0]!.ranges).toEqual([{ blockId: "p1", from: 9, to: 14 }]);
    expect(visibleError(composeForm())).toBeFalsy();
  });

  test("the form stays beside the words that moved", async () => {
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, storeFor());
    popover.compose();
    await settle();
    editedBy(controller, [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "Oh, " }] }]);
    await settle();
    expect(popover.isOpen).toBe(true);
    expect(popover.isComposing).toBe(true);
  });

  test("words changed under the comment are not marked: the thread is saved and opens, saying so", async () => {
    const store = storeFor();
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, store);
    popover.compose();
    await settle();
    composeForm().querySelector("textarea")!.value = "Why?";
    // Someone replaces "brave" with other words.
    editedBy(controller, [
      { type: "remove_inline", blockId: "p1", offset: 6, length: 5 },
      { type: "insert_inline", blockId: "p1", offset: 6, inlines: [{ text: "other" }] },
    ]);
    await settle();
    submitForm(composeForm());

    await until(() => expect(status()).toContain("The commented words were removed"));
    await until(() => expect(bodies()).toEqual(["Why?"]));
    expect(document.activeElement).toBe(replyInput());
    expect(replyInput().value).toBe("");
    expect(findCommentThreads(controller.doc)).toEqual([]);
    expect(controller.runs.some((run) => run.command === "addComment")).toBe(false);
    expect(await store.list(documentId)).toHaveLength(1);
  });
});

describe("a request that finishes after the person moved on", () => {
  test("the mark goes on, and the caret and focus stay where they are", async () => {
    const { store, release } = slowStore();
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover, root } = await mountComments(controller, store);
    popover.compose();
    await settle();
    composeForm().querySelector("textarea")!.value = "Why?";
    submitForm(composeForm());
    await settle();

    // The person clicks elsewhere in the text: the form closes and the caret moves.
    (root.querySelector("ui-popover") as HTMLElement & { api: { setOpen(open: boolean, options: { reason: string }): boolean } }).api.setOpen(false, { reason: "outside-press" });
    controller.select(caret("p2", 3));
    const focusBefore = controller.focusCount;
    release();

    await until(() => expect(findCommentThreads(controller.doc)).toHaveLength(1));
    expect(findCommentThreads(controller.doc)[0]!.ranges).toEqual([{ blockId: "p1", from: 6, to: 11 }]);
    expect(controller.selection).toEqual(caret("p2", 3));
    expect(controller.focusCount).toBe(focusBefore);
  });
});

describe("a thread popover", () => {
  test("opens beside commented words when the caret is in them, showing who said what and when", async () => {
    const store = storeFor();
    const { thread, controller } = await threadOnBrave(store);
    const { popover } = await mountComments(controller, store);

    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    const comment = content().querySelector(".molat-comment")!;
    expect(comment.querySelector(".molat-comment-author")!.textContent).toBe("ana");
    expect(comment.querySelector(".molat-comment-body")!.textContent).toBe("Is this the right word?");
    expect(comment.querySelector("time")!.getAttribute("datetime")).toBe(new Date(thread.comments[0]!.createdAt).toISOString());
    // The text keeps the focus: opening on the caret never takes it.
    expect(content().getAttribute("initial-focus")).toBe("none");
  });

  test("shows a comment's text as text, never as markup", async () => {
    const store = storeFor();
    const { controller } = await threadOnBrave(store, '<img src=x onerror="alert(1)"><b>bold</b>');
    const { popover } = await mountComments(controller, store);
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    const body = content().querySelector(".molat-comment-body")!;
    expect(body.textContent).toBe('<img src=x onerror="alert(1)"><b>bold</b>');
    expect(body.children).toHaveLength(0);
  });

  test("a reply is added to the thread and the box is emptied", async () => {
    const store = storeFor();
    const { thread, controller } = await threadOnBrave(store);
    const { popover } = await mountComments(controller, store);
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));

    replyInput().value = "Yes, keep it.";
    submitForm(replyForm());
    await until(() => expect(content().querySelectorAll(".molat-comment")).toHaveLength(2));
    expect(replyInput().value).toBe("");
    expect(content().querySelectorAll(".molat-comment-body")[1]!.textContent).toBe("Yes, keep it.");
    expect((await store.get(thread.id))!.comments.map((comment) => comment.body)).toEqual(["Is this the right word?", "Yes, keep it."]);
  });

  test("Mod+Enter in the reply box sends it", async () => {
    const store = storeFor();
    const { thread, controller } = await threadOnBrave(store);
    const { popover } = await mountComments(controller, store);
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    replyInput().value = "Sent with the keyboard";
    replyInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    await until(async () => expect((await store.get(thread.id))!.comments).toHaveLength(1 + 1));
  });

  test("Resolve marks the thread resolved, styles its words as resolved and returns to the text", async () => {
    const store = storeFor();
    const { thread, controller } = await threadOnBrave(store);
    const { popover } = await mountComments(controller, store);
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));

    content().querySelector<HTMLButtonElement>('button[data-action="resolve"]')!.click();
    await until(() => expect(popover.isOpen).toBe(false));
    expect((await store.get(thread.id))!.isResolved).toBe(true);
    // The mark stays; the words lose their highlight.
    expect(findCommentThreads(controller.doc)).toHaveLength(1);
    expect(document.head.querySelector("style[data-molat-resolved-threads]")!.textContent).toContain(`[data-comment-thread="${thread.id}"]`);
    expect(controller.focusCount).toBe(1);
  });

  test("a resolved thread can be reopened from its popover", async () => {
    const store = storeFor();
    const { thread, controller } = await threadOnBrave(store);
    await store.resolve(thread.id, true);
    const { popover } = await mountComments(controller, store);
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    const resolve = content().querySelector<HTMLButtonElement>('button[data-action="resolve"]')!;
    expect(resolve.textContent).toBe("Reopen");
    resolve.click();
    await until(async () => expect((await store.get(thread.id))!.isResolved).toBe(false));
    expect(document.head.querySelector("style[data-molat-resolved-threads]")).toBeNull();
  });

  test("the resolved-thread style stays while an element still uses it, and goes with the last one", async () => {
    const store = storeFor();
    const { thread, controller } = await threadOnBrave(store);
    await store.resolve(thread.id, true);
    const { popover, panel } = await mountComments(controller, store);
    const style = () => document.head.querySelector("style[data-molat-resolved-threads]");
    await until(() => expect(style()?.textContent).toContain(`[data-comment-thread="${thread.id}"]`));

    popover.remove();
    await settle();
    expect(style()).not.toBeNull();
    panel.remove();
    await settle();
    expect(style()).toBeNull();
  });

  test("a mark whose thread the store doesn't have shows nothing, and is not an error", async () => {
    const controller = createTestEditor({ doc: commentedDoc("ghost-thread"), selection: caret("p1", 0) });
    const { popover, panel } = await mountComments(controller, storeFor());
    controller.select(caret("p1", 8));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await settle();
    expect(popover.isOpen).toBe(false);
    expect(panel.querySelector(".molat-comment-error:not([hidden])")).toBeNull();
    expect(items(panel, "open")).toEqual([]);
    expect(panel.querySelector<HTMLElement>(".molat-comment-empty")!.hidden).toBe(false);
  });

  test("a thread of another document shows nothing either", async () => {
    const store = storeFor();
    const elsewhere = await store.create("other-doc", { quote: "brave", blockId: "p1" }, "Not for this document");
    const controller = createTestEditor({ doc: commentedDoc(elsewhere.id), selection: caret("p1", 0) });
    const { popover } = await mountComments(controller, store);
    controller.select(caret("p1", 8));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(popover.isOpen).toBe(false);
  });

  test("typing inside commented words doesn't open it, and a caret in other words closes it", async () => {
    const store = storeFor();
    const { controller } = await threadOnBrave(store);
    const { popover } = await mountComments(controller, store);
    controller.select(caret("p1", 2));
    controller.apply({
      ops: [{ type: "insert_inline", blockId: "p1", offset: 8, inlines: [{ text: "x" }] }],
      actor: controller.actor,
      selectionAfter: caret("p1", 9),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(popover.isOpen).toBe(false);

    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    controller.select(caret("p1", 1));
    await until(() => expect(popover.isOpen).toBe(false));
  });

  test("after Escape it stays closed until the caret leaves the thread's words, and a click in them asks again", async () => {
    const store = storeFor();
    const { controller } = await threadOnBrave(store);
    const { root, popover } = await mountComments(controller, store);
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    escape(root);
    await settle();
    expect(popover.isOpen).toBe(false);
    expect(controller.focusCount).toBe(1);

    controller.select(caret("p1", 9));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(popover.isOpen).toBe(false);

    controller.select(caret("p1", 0));
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
  });

  test("opened by the keyboard it skips its entrance animation; opened by a click it grows in", async () => {
    const store = storeFor();
    const { controller } = await threadOnBrave(store);
    const { popover } = await mountComments(controller, store);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    expect(content().hasAttribute("data-molat-instant")).toBe(true);

    controller.select(caret("p1", 0));
    await until(() => expect(popover.isOpen).toBe(false));
    document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    expect(content().hasAttribute("data-molat-instant")).toBe(false);
  });

  test("two threads on the same words are both shown", async () => {
    const store = storeFor();
    const first = await store.create(documentId, { quote: "brave", blockId: "p1" }, "First thread");
    const second = await store.create(documentId, { quote: "brave", blockId: "p1" }, "Second thread");
    const marks = [
      { type: "comment", attrs: { thread: first.id } },
      { type: "comment", attrs: { thread: second.id } },
    ];
    const controller = createTestEditor({ doc: { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "brave", marks }] }] }, selection: caret("p1", 0) });
    const { popover } = await mountComments(controller, store);
    controller.select(caret("p1", 2));
    await until(() => expect(popover.isOpen).toBe(true));
    const bodies = [...content().querySelectorAll(".molat-comment-body")].map((body) => body.textContent);
    expect(bodies.sort()).toEqual(["First thread", "Second thread"]);
  });
});

describe("store errors", () => {
  test("a comment the store refuses shows why, inline, and keeps what was typed and the words unmarked", async () => {
    const store = storeFor({ accessFor: () => "read" });
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, store);
    popover.compose();
    await settle();
    const input = composeForm().querySelector("textarea")!;
    input.value = "A careful note";
    submitForm(composeForm());
    await until(() => expect(visibleError(composeForm())).toBeDefined());
    expect(visibleError(composeForm())!.textContent).toBe("You don't have permission to comment on this document.");
    expect(input.value).toBe("A careful note");
    expect(popover.isOpen).toBe(true);
    expect(findCommentThreads(controller.doc)).toEqual([]);
    expect(controller.runs).toEqual([]);
  });

  test("a comment over the store's limit says it is too long, and keeps the text", async () => {
    const store = storeFor();
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, store);
    popover.compose();
    await settle();
    const input = composeForm().querySelector("textarea")!;
    input.value = "x".repeat(10_001);
    submitForm(composeForm());
    await until(() => expect(visibleError(composeForm())).toBeDefined());
    expect(visibleError(composeForm())!.textContent).toBe("That's too long to post. Shorten it and try again.");
    expect(input.value).toHaveLength(10_001);
    expect(await store.list(documentId)).toEqual([]);
  });

  test("a reply the store refuses keeps the typed reply in its box", async () => {
    const memory = createMemoryBackend({ accessFor: (actor) => (actor.id === "reader" ? "read" : "edit") });
    const { thread, controller } = await threadOnBrave(memory.backend({ actor: writer }).comments!);
    const reader = memory.backend({ actor: { kind: "user", id: "reader" } }).comments!;
    const { popover } = await mountComments(controller, reader);
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));

    replyInput().value = "I can only read";
    submitForm(replyForm());
    await until(() => expect(visibleError(content())).toBeDefined());
    expect(visibleError(content())!.textContent).toBe("You don't have permission to comment on this document.");
    expect(replyInput().value).toBe("I can only read");
    expect((await reader.get(thread.id))!.comments).toHaveLength(1);
  });

  test("a reply over the limit keeps the text, and a shorter one then goes through", async () => {
    const store = storeFor();
    const { thread, controller } = await threadOnBrave(store);
    const { popover } = await mountComments(controller, store);
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    replyInput().value = "y".repeat(10_001);
    submitForm(replyForm());
    await until(() => expect(visibleError(content())).toBeDefined());
    expect(visibleError(content())!.textContent).toContain("too long");
    expect(replyInput().value).toHaveLength(10_001);

    replyInput().value = "Short enough";
    replyInput().dispatchEvent(new Event("input", { bubbles: true }));
    expect(visibleError(content())).toBeUndefined();
    submitForm(replyForm());
    await until(async () => expect((await store.get(thread.id))!.comments).toHaveLength(2));
  });

  test("when the words can't be marked after the thread is stored, a second try marks them without a second thread", async () => {
    const store = storeFor();
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, store);
    popover.compose();
    await settle();
    const input = composeForm().querySelector("textarea")!;
    input.value = "Keep this";
    controller.refused.add("addComment");
    submitForm(composeForm());
    await until(() => expect(visibleError(composeForm())).toBeDefined());
    expect(visibleError(composeForm())!.textContent).toContain("listed in the comments panel");
    expect(input.value).toBe("Keep this");
    expect(await store.list(documentId)).toHaveLength(1);

    controller.refused.delete("addComment");
    submitForm(composeForm());
    await until(() => expect(findCommentThreads(controller.doc)).toHaveLength(1));
    expect(await store.list(documentId)).toHaveLength(1);
  });
});

describe("the panel", () => {
  test("lists open threads in the order of their words, then detached ones, and resolved ones in a collapsible section", async () => {
    const store = storeFor();
    const second = await store.create(documentId, { quote: "Second", blockId: "p2" }, "About the second block");
    const first = await store.create(documentId, { quote: "brave", blockId: "p1" }, "About brave");
    const gone = await store.create(documentId, { quote: "deleted words", blockId: "p2" }, "Text was removed");
    const done = await store.create(documentId, { quote: "world", blockId: "p1" }, "Settled");
    await store.reply(first.id, "A reply");
    await store.resolve(done.id, true);
    const controller = createTestEditor({ doc: commentedDoc(first.id, second.id), selection: caret("p1", 0) });
    const { panel } = await mountComments(controller, store);
    await until(() => expect(items(panel, "open")).toHaveLength(3));

    expect(items(panel, "open").map((item) => item.dataset["thread"])).toEqual([first.id, second.id, gone.id]);
    const brave = items(panel, "open")[0]!;
    expect(brave.querySelector(".molat-comment-quote")!.textContent).toBe("brave");
    expect(brave.querySelector(".molat-comment-excerpt")!.textContent).toBe("About brave");
    expect(brave.querySelector(".molat-comment-replies")!.textContent).toBe("1 reply");
    expect(brave.hasAttribute("data-detached")).toBe(false);

    const detached = items(panel, "open")[2]!;
    expect(detached.hasAttribute("data-detached")).toBe(true);
    expect(detached.querySelector(".molat-comment-quote")!.textContent).toBe("deleted words");
    expect(detached.textContent).toContain("The text was removed");

    expect(panel.querySelector<HTMLElement>("details")!.hidden).toBe(false);
    expect(panel.querySelector("[data-count]")!.textContent).toBe("1");
    expect(items(panel, "resolved").map((item) => item.dataset["thread"])).toEqual([done.id]);
  });

  test("shows a comment's text as text", async () => {
    const store = storeFor({}, { kind: "user", id: "<b>ana</b>" });
    const thread = await store.create(documentId, { quote: "<i>q</i>", blockId: "p1" }, "<u>body</u>");
    const controller = createTestEditor({ doc: commentedDoc(thread.id), selection: caret("p1", 0) });
    const { panel } = await mountComments(controller, store);
    await until(() => expect(items(panel, "open")).toHaveLength(1));
    expect(panel.querySelector("u, i, b")).toBeNull();
    expect(items(panel, "open")[0]!.textContent).toContain("<u>body</u>");
    expect(items(panel, "open")[0]!.textContent).toContain("<b>ana</b>");
  });

  test.each(["pushes", "doesn't push"])("a reply sent after someone else answered and resolved the thread shows it as it is now, in a store that %s changes", async (kind) => {
    const memory = createMemoryBackend();
    const { subscribe, ...quiet } = memory.backend({ actor: writer }).comments!;
    const mine: CommentStore = kind === "pushes" ? { ...quiet, subscribe: subscribe! } : quiet;
    const bens = memory.backend({ actor: { kind: "user", id: "ben" } }).comments!;
    const { thread, controller } = await threadOnBrave(mine);
    const { popover, panel } = await mountComments(controller, mine);
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    replyInput().value = "Mine";
    await bens.reply(thread.id, "Ben's answer");
    await bens.resolve(thread.id, true);
    submitForm(replyForm());

    await until(() => expect(bodies()).toEqual(["Is this the right word?", "Ben's answer", "Mine"]));
    expect(content().querySelector('button[data-action="resolve"]')!.textContent).toBe("Reopen");
    expect(items(panel, "open")).toEqual([]);
    expect(items(panel, "resolved")[0]!.textContent).toContain("2 replies");
    expect(replyInput().value).toBe("");
  });

  test("resolving keeps an answer that arrived since the thread was opened", async () => {
    const memory = createMemoryBackend();
    const mine = memory.backend({ actor: writer }).comments!;
    const { thread, controller } = await threadOnBrave(mine);
    const { popover, panel } = await mountComments(controller, mine);
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    await memory.backend({ actor: { kind: "user", id: "ben" } }).comments!.reply(thread.id, "Ben's answer");
    content().querySelector<HTMLButtonElement>('button[data-action="resolve"]')!.click();
    await until(() => expect(items(panel, "resolved")).toHaveLength(1));
    expect(items(panel, "resolved")[0]!.textContent).toContain("1 reply");
  });

  test("the focus stays on a thread when someone else changes it or another one, and goes to the next when it is resolved", async () => {
    const memory = createMemoryBackend();
    const mine = memory.backend({ actor: writer }).comments!;
    const bens = memory.backend({ actor: { kind: "user", id: "ben" } }).comments!;
    const first = await mine.create(documentId, { quote: "brave", blockId: "p1" }, "One");
    const second = await mine.create(documentId, { quote: "Second", blockId: "p2" }, "Two");
    const controller = createTestEditor({ doc: commentedDoc(first.id, second.id), selection: caret("p1", 0) });
    const { panel } = await mountComments(controller, mine);
    await until(() => expect(items(panel, "open")).toHaveLength(2));
    const focused = () => (document.activeElement as HTMLElement).dataset["thread"];
    const button = items(panel, "open")[0]!;
    button.focus();

    // Another thread changes: this one isn't even drawn again.
    await bens.reply(second.id, "Answer");
    await until(() => expect(items(panel, "open")[1]!.textContent).toContain("1 reply"));
    expect(document.activeElement).toBe(button);

    await bens.reply(first.id, "Answer");
    await until(() => expect(items(panel, "open")[0]!.textContent).toContain("1 reply"));
    expect(focused()).toBe(first.id);

    await bens.resolve(first.id, true);
    await until(() => expect(items(panel, "open")).toHaveLength(1));
    expect(focused()).toBe(second.id);

    // The last one goes into the closed Resolved list: the focus is on what opens it.
    await bens.resolve(second.id, true);
    await until(() => expect(items(panel, "open")).toHaveLength(0));
    expect(document.activeElement).toBe(panel.querySelector("summary"));
  });

  test("a change by someone else never brings the focus into the panel", async () => {
    const memory = createMemoryBackend();
    const mine = memory.backend({ actor: writer }).comments!;
    const { thread, controller } = await threadOnBrave(mine);
    const { panel } = await mountComments(controller, mine);
    await until(() => expect(items(panel, "open")).toHaveLength(1));
    await memory.backend({ actor: { kind: "user", id: "ben" } }).comments!.reply(thread.id, "Answer");
    await until(() => expect(items(panel, "open")[0]!.textContent).toContain("1 reply"));
    expect(document.activeElement).toBe(document.body);
  });

  test("names an agent's comment as an agent's", async () => {
    const agent = createMemoryBackend().backend({ actor: { kind: "agent", id: "claude" } }).comments!;
    const thread = await agent.create(documentId, { quote: "brave", blockId: "p1" }, "From an agent");
    const controller = createTestEditor({ doc: commentedDoc(thread.id), selection: caret("p1", 0) });
    const { panel } = await mountComments(controller, agent);
    await until(() => expect(items(panel, "open")).toHaveLength(1));
    expect(items(panel, "open")[0]!.querySelector(".molat-comment-meta .molat-comment-author")!.textContent).toBe("claude (agent)");
  });

  test("the panel and the popover show the names the editor is given, and keep a reply being typed", async () => {
    const store = storeFor();
    const { controller } = await threadOnBrave(store);
    const { root, popover, panel } = await mountComments(controller, store, "<molat-editor></molat-editor>");
    const editor = root.querySelector<MolatEditor>("molat-editor")!;
    editor.controller = controller;
    controller.select(caret("p1", 8));
    await until(() => expect(popover.isOpen).toBe(true));
    replyInput().value = "Half a reply";
    const names = () => [panel, content()].map((place) => place.querySelector(".molat-comment-author")!.textContent);
    expect(names()).toEqual(["ana", "ana"]);
    editor.authorNames = (author) => (author.id === "ana" ? "Ana María" : null);
    expect(names()).toEqual(["Ana María", "Ana María"]);
    expect(replyInput().value).toBe("Half a reply");
  });

  test("choosing a thread selects its words in the text", async () => {
    const store = storeFor();
    const { thread, controller } = await threadOnBrave(store);
    const { panel } = await mountComments(controller, store);
    await until(() => expect(items(panel, "open")).toHaveLength(1));
    items(panel, "open")[0]!.click();
    expect(controller.selection).toEqual(range("p1", 6, 11));
    expect(controller.focusCount).toBe(1);
    expect(items(panel, "open")[0]!.dataset["thread"]).toBe(thread.id);
  });

  test.each([
    ["its words are in the text", { quote: "brave", blockId: "p1" }, true],
    ["its words were deleted", { quote: "gone", blockId: "p1" }, false],
  ])("choosing a thread opens it with the focus in its reply box, when %s", async (_when, anchor, isInText) => {
    const store = storeFor();
    const { thread, controller } = isInText ? await threadOnBrave(store) : { thread: await store.create(documentId, anchor, "Where did it go?"), controller: createTestEditor({ doc: commentedDoc(), selection: caret("p1", 0) }) };
    const { root, popover, panel } = await mountComments(controller, store);
    await until(() => expect(items(panel, "open")).toHaveLength(1));
    items(panel, "open")[0]!.click();
    await until(() => expect(popover.isOpen).toBe(true));
    const reply = root.ownerDocument.querySelector<HTMLTextAreaElement>(`[data-thread="${thread.id}"] textarea`)!;
    expect(document.activeElement).toBe(reply);
  });

  test("choosing a detached thread selects the words it quoted, where they still are in its block", async () => {
    const store = storeFor();
    const detached = await store.create(documentId, { quote: "Second", blockId: "p2" }, "Where did it go?");
    const controller = createTestEditor({ doc: commentedDoc(), selection: caret("p1", 0) });
    const { panel } = await mountComments(controller, store);
    await until(() => expect(items(panel, "open")).toHaveLength(1));
    expect(items(panel, "open")[0]!.dataset["thread"]).toBe(detached.id);
    items(panel, "open")[0]!.click();
    expect(controller.selection).toEqual(range("p2", 0, 6));
  });

  test("a thread whose mark is removed from the text moves to detached", async () => {
    const store = storeFor();
    const { thread, controller } = await threadOnBrave(store);
    const { panel } = await mountComments(controller, store);
    await until(() => expect(items(panel, "open")).toHaveLength(1));
    expect(items(panel, "open")[0]!.hasAttribute("data-detached")).toBe(false);

    controller.apply({ ops: [{ type: "remove_mark", blockId: "p1", from: 6, to: 11, markType: "comment", attrs: { thread: thread.id } }], actor: controller.actor });
    await until(() => expect(items(panel, "open")[0]!.hasAttribute("data-detached")).toBe(true));
  });

  test("a thread a peer started appears once its mark arrives in the document", async () => {
    const store = storeFor();
    const controller = createTestEditor({ doc: commentedDoc(), selection: caret("p1", 0) });
    const { panel } = await mountComments(controller, store);
    expect(items(panel, "open")).toEqual([]);
    const peers = await store.create(documentId, { quote: "brave", blockId: "p1" }, "From a peer");
    controller.select(range("p1", 6, 11));
    controller.run("addComment", { thread: peers.id });
    await until(() => expect(items(panel, "open")).toHaveLength(1));
  });

  test("a failed read says so and lists nothing", async () => {
    const store = storeFor({ accessFor: () => "none" });
    const controller = createTestEditor({ doc: commentedDoc(), selection: caret("p1", 0) });
    const { panel } = await mountComments(controller, store);
    await until(() => expect(panel.querySelector<HTMLElement>("[data-status]")!.hidden).toBe(false));
    expect(panel.querySelector("[data-status]")!.textContent).toBe("You don't have permission to comment on this document.");
    expect(items(panel, "open")).toEqual([]);
  });
});

describe("asking for a thread from a slow store", () => {
  const input = () => content().querySelector<HTMLTextAreaElement>(".molat-comment-threads > :first-child textarea")!;

  /** Two threads, on "brave" and "Second", in a store whose next reads each wait for their turn: `answer` lets the oldest one through, or fails it. */
  async function slowThreads() {
    const store = storeFor();
    const first = await store.create(documentId, { quote: "brave", blockId: "p1" }, "On brave");
    const second = await store.create(documentId, { quote: "Second", blockId: "p2" }, "On second");
    const reads: { answer(error?: Error): void }[] = [];
    const slow: CommentStore = {
      ...store,
      get: async (id) => {
        const thread = await store.get(id);
        await new Promise<void>((resolve, reject) => reads.push({ answer: (error) => (error ? reject(error) : resolve()) }));
        return thread;
      },
    };
    const controller = createTestEditor({ doc: commentedDoc(first.id, second.id), selection: caret("p1", 0) });
    const { root, popover } = await mountComments(controller, slow);
    controller.select(caret("p1", 8));
    /** Waits for a read to be asked for, then answers it. */
    const answer = async (error?: Error) => {
      await until(() => expect(reads.length).toBeGreaterThan(0));
      reads.shift()!.answer(error);
      await settle();
    };
    // The caret asked for the thread too; that answer is dropped once the person asks.
    await until(() => expect(reads).toHaveLength(1));
    return { store, first, second, controller, root, popover, reads, answer };
  }

  test("the reply box is open and focused at once, and what is typed in it stays when the thread arrives", async () => {
    const { popover, reads, answer } = await slowThreads();
    expect(popover.start()).toBe(true);
    // At once: before any promise or frame.
    expect(popover.isOpen).toBe(true);
    const box = input();
    expect(document.activeElement).toBe(box);
    expect(status()).toBe("Loading comments…");
    box.value = "Keep";
    await until(() => expect(reads).toHaveLength(2));
    await answer();
    expect(bodies()).toEqual([]);
    await answer();
    await until(() => expect(bodies()).toEqual(["On brave"]));
    // The same box, never moved: a word being composed isn't cut off.
    expect(input()).toBe(box);
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe("Keep");
    expect(status()).toBeNull();
  });

  test("a new comment's box has the focus at once too", async () => {
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { popover } = await mountComments(controller, storeFor());
    expect(popover.start()).toBe(true);
    expect(document.activeElement).toBe(composeForm().querySelector("textarea"));
  });

  test("Escape while loading returns to the text, the thread doesn't open again, and the reply is there next time", async () => {
    const { controller, root, popover, answer } = await slowThreads();
    popover.start();
    input().value = "Half a reply";
    const focusBefore = controller.focusCount;
    escape(root);
    expect(controller.focusCount).toBe(focusBefore + 1);
    await answer();
    await answer();
    expect(popover.isOpen).toBe(false);
    popover.start();
    expect(input().value).toBe("Half a reply");
    await answer();
    await until(() => expect(bodies()).toEqual(["On brave"]));
    expect(input().value).toBe("Half a reply");
  });

  test("a load that fails says why and keeps the box, and Reply then reads the thread and sends", async () => {
    const { store, first, popover, answer } = await slowThreads();
    popover.start();
    await answer();
    input().value = "Keep it";
    await answer(new BackendError("offline", "no connection"));
    await until(() => expect(status()).toContain("Can't reach the comments service."));
    expect(document.activeElement).toBe(input());
    // Typing on doesn't take the reason away: the comments are still missing.
    input().dispatchEvent(new Event("input", { bubbles: true }));
    expect(status()).toContain("Can't reach the comments service.");
    expect(input().value).toBe("Keep it");
    // There is no thread to resolve yet.
    expect(content().querySelector<HTMLElement>('button[data-action="resolve"]')!.hidden).toBe(true);
    submitForm(replyForm());
    await answer();
    await until(() => expect(bodies()).toEqual(["On brave", "Keep it"]));
    expect(input().value).toBe("");
    expect(status()).toBeNull();
    expect((await store.get(first.id))!.comments.map((comment) => comment.body)).toEqual(["On brave", "Keep it"]);
  });

  test("a load that ends after the popover moved to another thread changes nothing, and each reply stays with its thread", async () => {
    const { controller, popover, reads, answer } = await slowThreads();
    popover.start();
    input().value = "About brave";
    await until(() => expect(reads).toHaveLength(2));
    controller.select(caret("p2", 3));
    popover.start();
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
    input().value = "About second";
    await until(() => expect(reads).toHaveLength(3));
    // The newest first, then the old ones.
    reads.pop()!.answer();
    await until(() => expect(bodies()).toEqual(["On second"]));
    while (reads.length > 0) await answer();
    expect(bodies()).toEqual(["On second"]);
    expect(input().value).toBe("About second");
    controller.select(caret("p1", 8));
    popover.start();
    expect(input().value).toBe("About brave");
  });

  test("a reply sent before its thread arrived is shown once, also when an older answer comes last", async () => {
    const { store, first, popover, reads, answer } = await slowThreads();
    popover.start();
    await until(() => expect(reads).toHaveLength(2));
    input().value = "Quick reply";
    submitForm(replyForm());
    await until(() => expect(reads).toHaveLength(3));
    input().value = "Quick reply, and more";
    reads.pop()!.answer();
    await until(() => expect(bodies()).toEqual(["On brave", "Quick reply"]));
    // Words typed while it was sent aren't cleared with it.
    expect(input().value).toBe(", and more");
    while (reads.length > 0) await answer();
    await settle();
    expect(bodies()).toEqual(["On brave", "Quick reply"]);
    expect((await store.get(first.id))!.comments).toHaveLength(2);
  });

  test("a thread that doesn't exist says so and takes the focus, or keeps the reply typed for it", async () => {
    const controller = createTestEditor({ doc: commentedDoc("ghost-thread"), selection: caret("p1", 8) });
    const { popover } = await mountComments(controller, storeFor());
    popover.start();
    await until(() => expect(visibleError(content())?.textContent).toBe("This comment thread no longer exists."));
    expect(document.activeElement).toBe(visibleError(content()));
    expect(replyInput()).toBeNull();
    popover.start();
    input().value = "Too late";
    await until(() => expect(status()).toBe("This comment thread no longer exists."));
    expect(document.activeElement).toBe(input());
    expect(input().value).toBe("Too late");
  });

  test("a reply never goes to another document's thread", async () => {
    const store = storeFor();
    const elsewhere = await store.create("other-doc", { quote: "brave", blockId: "p1" }, "Not for this document");
    const controller = createTestEditor({ doc: commentedDoc(elsewhere.id), selection: caret("p1", 8) });
    const { popover } = await mountComments(controller, store);
    popover.start();
    input().value = "Hello";
    submitForm(replyForm());
    await until(() => expect(status()).toBe("This comment thread no longer exists."));
    expect((await store.get(elsewhere.id))!.comments).toHaveLength(1);
    expect(bodies()).toEqual([]);
  });
});

describe("a request that finishes changes its own form, and leaves the person where they are", () => {
  const box = () => content().querySelector<HTMLTextAreaElement>("form:not([hidden]) textarea[data-autofocus]")!;
  const text = (controller: TestEditor) => controller.doc.blocks.map((block) => (block.content ?? []).map((run) => ("text" in run ? run.text : "")).join(""));

  /** Threads on "brave" and "Second", in a store whose writes each wait until the test finishes them, by name. */
  async function heldWrites(selection = range("p1", 6, 11), marked: { brave?: boolean; second?: boolean } = {}) {
    const store = storeFor();
    const brave = await store.create(documentId, { quote: "brave", blockId: "p1" }, "On brave");
    const second = await store.create(documentId, { quote: "Second", blockId: "p2" }, "On second");
    const held: { readonly name: string; finish(error?: Error): void }[] = [];
    const turn = (name: string) => new Promise<void>((resolve, reject) => held.push({ name, finish: (error) => (error ? reject(error) : resolve()) }));
    const slow: CommentStore = {
      ...store,
      create: async (document, anchor, body) => (await turn("create"), store.create(document, anchor, body)),
      reply: async (thread, body) => (await turn("reply"), store.reply(thread, body)),
      resolve: async (thread, isResolved) => (await turn("resolve"), store.resolve(thread, isResolved)),
    };
    const controller = createTestEditor({ doc: commentedDoc(marked.brave ? brave.id : undefined, marked.second ? second.id : undefined), selection });
    const { root, popover } = await mountComments(controller, slow);
    const finish = async (name: string, error?: Error) => {
      await until(() => expect(held.map((write) => write.name)).toContain(name));
      held.splice(held.findIndex((write) => write.name === name), 1)[0]!.finish(error);
      // Everything that follows from it, down to the last promise.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await settle();
    };
    return { store, brave, second, controller, root, popover, held, finish };
  }

  test("words typed after a new comment is sent become a reply to it, with the focus and nothing selected in the text", async () => {
    const { controller, popover, finish } = await heldWrites();
    popover.start();
    box().value = "Why brave?";
    submitForm(composeForm());
    box().value = "Why brave? And another thing";
    await finish("create");
    expect(findCommentThreads(controller.doc)).toHaveLength(1);
    expect(popover.isOpen).toBe(true);
    expect(popover.isComposing).toBe(false);
    await until(() => expect(bodies()).toEqual(["Why brave?"]));
    expect(replyInput().value).toBe(" And another thing");
    expect(document.activeElement).toBe(replyInput());
    expect(controller.focusCount).toBe(0);
    expect(controller.selection).toEqual(caret("p1", 11));
    expect(text(controller)).toEqual(["Hello brave world", "Second block"]);
  });

  test("after a comment on words chosen backwards the caret is after them too", async () => {
    const { controller, popover, finish } = await heldWrites(range("p1", 11, 6));
    popover.start();
    box().value = "Why?";
    submitForm(composeForm());
    await finish("create");
    expect(popover.isOpen).toBe(false);
    expect(controller.selection).toEqual(caret("p1", 11));
  });

  test("a new comment that finishes while the person is in another thread, or in another new comment, leaves both alone", async () => {
    const { controller, root, popover, finish } = await heldWrites(range("p1", 6, 11), { second: true });
    popover.start();
    box().value = "First";
    submitForm(composeForm());
    escape(root);
    controller.select(caret("p2", 3));
    popover.start();
    await until(() => expect(bodies()).toEqual(["On second"]));
    const reply = replyInput();
    reply.value = "Half a reply";
    await finish("create");
    expect(findCommentThreads(controller.doc)).toHaveLength(2);
    expect(popover.isOpen).toBe(true);
    expect(document.activeElement).toBe(reply);
    expect(reply.value).toBe("Half a reply");
    expect(bodies()).toEqual(["On second"]);
    expect(controller.selection).toEqual(caret("p2", 3));
    escape(root);

    // The same with two new comments: the second can be sent while the first is on its way.
    controller.select(range("p1", 0, 5));
    popover.start();
    box().value = "On hello";
    submitForm(composeForm());
    escape(root);
    controller.select(range("p1", 12, 17));
    popover.start();
    const world = box();
    expect(world.value).toBe("");
    world.value = "On world";
    await finish("create");
    expect(document.activeElement).toBe(world);
    expect(world.value).toBe("On world");
    submitForm(composeForm());
    await finish("create");
    expect(findCommentThreads(controller.doc)).toHaveLength(4);
    expect(popover.isOpen).toBe(false);
  });

  test("a new comment that fails after the person moved on is there again on the same words", async () => {
    const { controller, root, popover, finish } = await heldWrites();
    popover.start();
    box().value = "Don't lose me";
    submitForm(composeForm());
    escape(root);
    controller.select(range("p1", 0, 5));
    popover.start();
    await finish("create", new BackendError("offline", "no connection"));
    expect(visibleError(composeForm())).toBeUndefined();
    escape(root);
    controller.select(range("p1", 6, 11));
    popover.start();
    expect(box().value).toBe("Don't lose me");
  });

  test("Resolve that finishes after the person moved to another thread leaves that one open", async () => {
    const { store, brave, controller, popover, finish } = await heldWrites(caret("p1", 8), { brave: true, second: true });
    popover.start();
    await until(() => expect(bodies()).toEqual(["On brave"]));
    content().querySelector<HTMLButtonElement>('button[data-action="resolve"]')!.click();
    controller.select(caret("p2", 3));
    popover.start();
    await until(() => expect(bodies()).toEqual(["On second"]));
    const reply = replyInput();
    await finish("resolve");
    expect((await store.get(brave.id))!.isResolved).toBe(true);
    expect(popover.isOpen).toBe(true);
    expect(document.activeElement).toBe(reply);
    expect(controller.focusCount).toBe(0);
  });

  test("Resolve that finishes after the thread was closed and opened again, or a reply was started, leaves it open", async () => {
    const { root, popover, controller, finish } = await heldWrites(caret("p1", 8), { brave: true });
    const resolve = () => content().querySelector<HTMLButtonElement>('button[data-action="resolve"]')!;
    popover.start();
    await until(() => expect(bodies()).toEqual(["On brave"]));
    resolve().click();
    escape(root);
    popover.start();
    const focusBefore = controller.focusCount;
    await finish("resolve");
    expect(resolve().textContent).toBe("Reopen");
    expect(popover.isOpen).toBe(true);

    resolve().click();
    await finish("resolve");
    resolve().click();
    replyInput().value = "Wait";
    await finish("resolve");
    expect(popover.isOpen).toBe(true);
    expect(document.activeElement).toBe(replyInput());
    expect(controller.focusCount).toBe(focusBefore);
  });

  test("a reply that lands while another thread loads, which turns out to be gone, says so there and keeps the focus", async () => {
    const { store, second, controller, popover, finish } = await heldWrites(caret("p1", 8), { brave: true, second: true });
    popover.start();
    await until(() => expect(bodies()).toEqual(["On brave"]));
    replyInput().value = "Sent on brave";
    submitForm(replyForm());
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const slow = popover.store!;
    const get = slow.get;
    slow.get = async (id) => (id === second.id ? (await answered, null) : get(id));
    controller.select(caret("p2", 3));
    popover.start();
    await finish("reply");
    answer();
    await until(() => expect(visibleError(content())?.textContent).toBe("This comment thread no longer exists."));
    expect(popover.isOpen).toBe(true);
    expect(document.activeElement).toBe(visibleError(content()));
    expect(await store.get(second.id)).not.toBeNull();
  });

  const removeBrave = (controller: TestEditor) => editedBy(controller, [{ type: "remove_inline", blockId: "p1", offset: 6, length: 5 }]);

  test("words added after a new comment is sent can still be sent when the commented words are removed meanwhile", async () => {
    const { store, controller, popover, finish } = await heldWrites();
    popover.start();
    box().value = "one";
    submitForm(composeForm());
    box().value = "one two";
    removeBrave(controller);
    await finish("create");
    await until(() => expect(bodies()).toEqual(["one"]));
    expect(status()).toContain("The commented words were removed");
    expect(replyInput().value).toBe(" two");
    expect(document.activeElement).toBe(replyInput());
    submitForm(replyForm());
    await finish("reply");
    const threads = await store.list(documentId);
    expect(threads.at(-1)!.comments.map((comment) => comment.body)).toEqual(["one", "two"]);
    expect(replyInput().value).toBe("");
  });

  test("when that form was already dismissed, choosing the thread in the panel brings the added words back", async () => {
    const { controller, root, popover, finish } = await heldWrites();
    const panel = root.querySelector<MolatCommentPanel>("molat-comment-panel")!;
    popover.start();
    box().value = "one";
    submitForm(composeForm());
    box().value = "one two";
    escape(root);
    removeBrave(controller);
    await finish("create");
    expect(popover.isOpen).toBe(false);
    const item = () => items(panel, "open").find((entry) => entry.textContent!.includes("one"))!;
    await until(() => expect(item().hasAttribute("data-detached")).toBe(true));
    item().click();
    expect(popover.isOpen).toBe(true);
    expect(document.activeElement).toBe(replyInput());
    expect(replyInput().value).toBe(" two");
    // A thread with nothing unsent opens too: with its words gone, the panel is the only way to read or answer it.
    escape(root);
    items(panel, "open").find((entry) => entry.textContent!.includes("On brave"))!.click();
    await settle();
    expect(popover.isOpen).toBe(true);
    expect(replyInput().value).toBe("");
  });

  test("an unsent comment is there again when the same words are selected the other way", async () => {
    const { controller, root, popover } = await heldWrites();
    popover.start();
    box().value = "Unsent";
    escape(root);
    controller.select(range("p1", 11, 6));
    popover.start();
    expect(box().value).toBe("Unsent");
  });

  test("Resolve leaves the caret after the commented words, and the thread closed", async () => {
    const { controller, popover, finish } = await heldWrites(caret("p1", 8), { brave: true });
    popover.start();
    await until(() => expect(bodies()).toEqual(["On brave"]));
    content().querySelector<HTMLButtonElement>('button[data-action="resolve"]')!.click();
    await finish("resolve");
    expect(controller.selection).toEqual(caret("p1", 11));
    expect(popover.isOpen).toBe(false);
  });

  test("a reply that lands while an input method is composing changes the box only once that ends", async () => {
    const { popover, finish } = await heldWrites(caret("p1", 8), { brave: true });
    popover.start();
    await until(() => expect(bodies()).toEqual(["On brave"]));
    const reply = replyInput();
    reply.value = "one";
    submitForm(replyForm());
    reply.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    reply.value = "oneに";
    await finish("reply");
    // The reply is shown at once; the box waits.
    expect(bodies()).toEqual(["On brave", "one"]);
    expect(reply.value).toBe("oneに");
    reply.value = "one日本";
    reply.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await until(() => expect(reply.value).toBe("日本"));
  });

  test("a new comment stored while an input method is composing waits for that too", async () => {
    const { popover, finish } = await heldWrites();
    popover.start();
    const input = box();
    input.value = "one";
    submitForm(composeForm());
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.value = "oneに";
    await finish("create");
    expect(popover.isComposing).toBe(true);
    expect(input.value).toBe("oneに");
    input.value = "one日本";
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await until(() => expect(popover.isComposing).toBe(false));
    expect(replyInput().value).toBe("日本");
    expect(document.activeElement).toBe(replyInput());
  });

  test("when someone removes the commented words, the reply being typed stays, says so, and can still be sent", async () => {
    const { store, brave, controller, popover, finish } = await heldWrites(caret("p1", 8), { brave: true });
    popover.start();
    await until(() => expect(bodies()).toEqual(["On brave"]));
    replyInput().value = "Half a reply";
    editedBy(controller, [{ type: "remove_inline", blockId: "p1", offset: 6, length: 5 }]);
    await settle();
    expect(popover.isOpen).toBe(true);
    expect(document.activeElement).toBe(replyInput());
    expect(replyInput().value).toBe("Half a reply");
    expect(status()).toContain("The commented words were removed");
    submitForm(replyForm());
    await finish("reply");
    expect((await store.get(brave.id))!.comments.map((comment) => comment.body)).toEqual(["On brave", "Half a reply"]);
    expect(popover.isOpen).toBe(true);
  });

  test("the words can go while the thread is still being read, and the message goes when they are back", async () => {
    const { controller, popover } = await heldWrites(caret("p1", 8), { brave: true });
    popover.start();
    const mark = controller.doc.blocks[0]!.content![1]!;
    editedBy(controller, [{ type: "remove_inline", blockId: "p1", offset: 6, length: 5 }]);
    await until(() => expect(bodies()).toEqual(["On brave"]));
    expect(status()).toContain("The commented words were removed");
    editedBy(controller, [{ type: "insert_inline", blockId: "p1", offset: 6, inlines: [mark] }]);
    await settle();
    expect(status()).toBeNull();
    expect(popover.isOpen).toBe(true);
  });
});

describe("the Comment button", () => {
  test("appears once comments are set up, is enabled over selected words, and starts a thread", async () => {
    const controller = createTestEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    const { root, popover } = await mountComments(controller, null, `<molat-toolbar></molat-toolbar>`);
    const toolbar = root.querySelector("molat-toolbar")!;
    const controls = () => [...toolbar.querySelectorAll<HTMLElement>("[data-comment-control]")];
    expect(controls().length).toBeGreaterThan(0);
    expect(controls().every((control) => control.hidden)).toBe(true);

    popover.store = storeFor();
    popover.documentId = documentId;
    await settle();
    expect(controls().every((control) => !control.hidden)).toBe(true);
    const wrapper = toolbar.querySelector('ui-toolbar-button[data-action="comment"]')!;
    expect(wrapper.hasAttribute("disabled")).toBe(false);
    expect(button(toolbar, "Comment").getAttribute("aria-keyshortcuts")).toBe("Control+Alt+M");

    button(toolbar, "Comment").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await settle();
    expect(popover.isComposing).toBe(true);
  });

  test("is disabled with the caret outside any selection", async () => {
    const controller = createTestEditor({ doc: commentedDoc(), selection: caret("p1", 3) });
    const { root } = await mountComments(controller, storeFor(), `<molat-toolbar></molat-toolbar>`);
    expect(root.querySelector('ui-toolbar-button[data-action="comment"]')!.hasAttribute("disabled")).toBe(true);
  });

  test("the bubble menu offers it too, and steps aside while the comment is written", async () => {
    const controller = createTestEditor({ doc: commentedDoc(), selection: caret("p1", 3) });
    const { popover } = await mountComments(controller, storeFor(), `<molat-bubble-menu></molat-bubble-menu>`);
    controller.select(range("p1", 6, 11));
    await settle();
    const bubble = document.querySelector<HTMLElement>(".molat-bubble-menu-content")!;
    expect(bubble.querySelector('ui-toolbar-button[data-action="comment"]')).not.toBeNull();
    button(bubble, "Comment").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await settle();
    expect(popover.isComposing).toBe(true);
    const bubblePopover = document.querySelector("molat-bubble-menu ui-popover") as HTMLElement & { open: boolean };
    expect(bubblePopover.open).toBe(false);
  });
});

describe("keyboard only", () => {
  function commentEditor() {
    const editor = createEditor({ doc: commentedDoc(), selection: range("p1", 6, 11) });
    // happy-dom lays nothing out; the popover needs a box to open beside.
    return Object.assign(editor, { rectOf: () => ({ x: 10, y: 10, width: 40, height: 16 }) });
  }

  const modAltM = () => new KeyboardEvent("keydown", { key: "m", code: "KeyM", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });

  test("Mod+Alt+M, type, Mod+Enter; then Tab from the caret into the thread, and Escape back to the text", async () => {
    const store = storeFor();
    const root = document.createElement("div");
    root.innerHTML = `<molat-editor></molat-editor><molat-comment-popover></molat-comment-popover>`;
    document.body.append(root);
    const editor = commentEditor();
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    const popover = root.querySelector<MolatCommentPopover>("molat-comment-popover")!;
    element.controller = popover.controller = editor;
    popover.store = store;
    popover.documentId = documentId;
    await settle();
    const surface = element.view!.dom;
    surface.focus();

    // Mod+Alt+M over the selected words opens the form, without animation, asking for focus in the box.
    const press = modAltM();
    surface.dispatchEvent(press);
    await settle();
    expect(press.defaultPrevented).toBe(true);
    expect(popover.isComposing).toBe(true);
    expect(content().hasAttribute("data-molat-instant")).toBe(true);
    expect(content().getAttribute("initial-focus")).toBe("[data-autofocus]");
    const input = composeForm().querySelector("textarea")!;
    expect(input.hasAttribute("data-autofocus")).toBe(true);

    input.value = "Typed without a mouse";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    await until(() => expect(findCommentThreads(editor.doc)).toHaveLength(1));
    expect(popover.isOpen).toBe(false);
    expect(document.activeElement).toBe(surface);

    // The caret in the words opens the thread without taking focus; Tab moves into its reply box.
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: caret("p1", 8), addToHistory: false });
    await until(() => expect(popover.isOpen).toBe(true));
    expect(document.activeElement).toBe(surface);
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    surface.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(replyInput());

    // Escape closes it and puts the caret back in the text.
    escape(root);
    await settle();
    expect(popover.isOpen).toBe(false);
    expect(document.activeElement).toBe(surface);
  });

  test("Mod+Alt+M with the caret in commented words opens the thread with focus in its reply box", async () => {
    const store = storeFor();
    const { thread } = await threadOnBrave(store);
    const root = document.createElement("div");
    root.innerHTML = `<molat-editor></molat-editor><molat-comment-popover></molat-comment-popover>`;
    document.body.append(root);
    const editor = createEditor({ doc: commentedDoc(thread.id), selection: caret("p1", 8) });
    Object.assign(editor, { rectOf: () => ({ x: 10, y: 10, width: 40, height: 16 }) });
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    const popover = root.querySelector<MolatCommentPopover>("molat-comment-popover")!;
    element.controller = popover.controller = editor;
    popover.store = store;
    popover.documentId = documentId;
    await settle();
    element.view!.dom.focus();
    element.view!.dom.dispatchEvent(modAltM());
    await until(() => expect(popover.isOpen).toBe(true));
    expect(content().getAttribute("initial-focus")).toBe("[data-autofocus]");
    expect(replyInput().hasAttribute("data-autofocus")).toBe(true);
  });

  test("with no comment popover for the editor, the key is left to the browser", async () => {
    const root = document.createElement("div");
    root.innerHTML = `<molat-editor></molat-editor>`;
    document.body.append(root);
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    element.controller = commentEditor();
    await settle();
    const press = modAltM();
    element.view!.dom.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
  });

  test("with a popover that has no store, the key is left to the browser too", async () => {
    const root = document.createElement("div");
    root.innerHTML = `<molat-editor></molat-editor><molat-comment-popover></molat-comment-popover>`;
    document.body.append(root);
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    const editor = commentEditor();
    element.controller = root.querySelector<MolatCommentPopover>("molat-comment-popover")!.controller = editor;
    await settle();
    const press = modAltM();
    element.view!.dom.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
  });
});

describe("deleting a thread", () => {
  const action = (name: string) => content().querySelector<HTMLButtonElement>(`button[data-action="${name}"]`)!;
  const notice = () => content().querySelector<HTMLElement>(".molat-comment-deleted")!;
  const rangesOf = (controller: TestEditor, thread: string) => findCommentThreads(controller.doc).find((found) => found.thread === thread)?.ranges;

  async function openOnBrave(store: CommentStore, body?: string) {
    const { thread, controller } = await threadOnBrave(store, body);
    const mounted = await mountComments(controller, store);
    controller.select(caret("p1", 8));
    await until(() => expect(mounted.popover.isOpen).toBe(true));
    return { thread, controller, ...mounted };
  }

  async function deleteIt() {
    action("delete").click();
    await until(() => expect(notice().hidden).toBe(false));
  }

  test("Delete takes the thread out of the store, the panel and the text, and Undo brings all of it back on the same words", async () => {
    const store = storeFor();
    const { thread, controller, popover, panel } = await openOnBrave(store);
    await store.reply(thread.id, "Yes");
    replyInput().value = "Half a rep";
    await deleteIt();
    expect(await store.get(thread.id)).toBeNull();
    expect(findCommentThreads(controller.doc)).toEqual([]);
    expect(items(panel, "open")).toEqual([]);
    expect(popover.isOpen).toBe(true);
    expect(document.activeElement).toBe(action("undo-delete"));
    // Text's own undo has nothing to do with it.
    expect(controller.can("undo")).toBe(false);

    // The words move, and are split over two blocks, before the Undo.
    controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "Oh! " }] }], actor: { kind: "user", id: "ben" } });
    controller.apply({ ops: [{ type: "split_block", blockId: "p1", offset: 12, newBlockId: "p1b" }], actor: { kind: "user", id: "ben" } });
    const selection = controller.selection;
    action("undo-delete").click();
    await until(() => expect(rangesOf(controller, thread.id)).toEqual([{ blockId: "p1", from: 10, to: 12 }, { blockId: "p1b", from: 0, to: 3 }]));
    await until(() => expect(items(panel, "open")).toHaveLength(1));
    expect(bodies()).toEqual(["Is this the right word?", "Yes"]);
    expect(notice().hidden).toBe(true);
    expect(replyInput().value).toBe("Half a rep");
    expect(document.activeElement).toBe(replyInput());
    expect(controller.selection).toEqual(selection);
  });

  test("Mod+Z on the notice is Undo, and a failed Undo says why and can be tried again", async () => {
    const sound = storeFor();
    let isDown = false;
    const store: CommentStore = {
      ...sound,
      delete: async (id, isDeleted) => {
        if (isDown) throw new BackendError("offline", "down");
        await sound.delete!(id, isDeleted);
      },
    };
    const { thread, controller } = await openOnBrave(store);
    await deleteIt();
    isDown = true;
    const undo = () => action("undo-delete").dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));
    undo();
    await until(() => expect(notice().textContent).toContain("Can't reach the comments service."));
    expect(rangesOf(controller, thread.id)).toBeUndefined();
    isDown = false;
    undo();
    await until(() => expect(rangesOf(controller, thread.id)).toEqual([{ blockId: "p1", from: 6, to: 11 }]));
  });

  test("Undo after the words were deleted brings the thread back without its place in the text", async () => {
    const store = storeFor();
    const { thread, controller, panel } = await openOnBrave(store);
    await deleteIt();
    controller.apply({ ops: [{ type: "remove_inline", blockId: "p1", offset: 6, length: 5 }], actor: { kind: "user", id: "ben" } });
    action("undo-delete").click();
    await until(() => expect(items(panel, "open")).toHaveLength(1));
    expect(rangesOf(controller, thread.id)).toBeUndefined();
    expect(status()).toContain("The commented words were removed from the text.");
  });

  test("a delete the store refuses changes nothing and says so", async () => {
    const store: CommentStore = { ...storeFor(), delete: () => Promise.reject(new BackendError("forbidden", "not yours")) };
    const { thread, controller, panel } = await openOnBrave(store);
    action("delete").click();
    await until(() => expect(visibleError(replyForm())?.textContent).toBe("You don't have permission to delete this thread."));
    expect(rangesOf(controller, thread.id)).toHaveLength(1);
    expect(items(panel, "open")).toHaveLength(1);
    expect(action("delete").disabled).toBe(false);
  });

  test("a store without delete gets no Delete button", async () => {
    const { delete: _, ...store } = storeFor();
    await openOnBrave(store);
    expect(action("resolve").hidden).toBe(false);
    expect(action("delete").hidden).toBe(true);
  });

  test("a list that was on its way when the thread was deleted doesn't put it back in the panel", async () => {
    const { subscribe: _, ...sound } = storeFor();
    let release: (() => void) | null = null;
    let isSlow = false;
    const store: CommentStore = {
      ...sound,
      list: async (id) => {
        const list = await sound.list(id);
        if (isSlow) await new Promise<void>((resolve) => (release = resolve));
        return list;
      },
    };
    const { panel } = await openOnBrave(store);
    isSlow = true;
    const reading = documentThreads(store, documentId).refresh();
    await until(() => expect(release).not.toBeNull());
    await deleteIt();
    release!();
    await reading;
    expect(items(panel, "open")).toEqual([]);
  });

  test("someone reading a thread another person deletes is told, keeps their reply, and gets the thread back on Undo", async () => {
    const backend = createMemoryBackend();
    const store = backend.backend({ actor: writer }).comments!;
    const ben = backend.backend({ actor: { kind: "user", id: "ben" } }).comments!;
    const { thread, popover } = await openOnBrave(store);
    replyInput().focus();
    replyInput().value = "I think";
    await ben.delete!(thread.id, true);
    await until(() => expect(status()).toBe("This comment thread no longer exists."));
    expect(popover.isOpen).toBe(true);
    expect(replyInput().value).toBe("I think");
    expect([action("resolve").hidden, action("delete").hidden]).toEqual([true, true]);
    await ben.delete!(thread.id, false);
    await until(() => expect(status()).toBeNull());
    expect(action("delete").hidden).toBe(false);
  });
});
