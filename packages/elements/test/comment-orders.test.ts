// @vitest-environment happy-dom
// The comment popover under random orders of opening, typing, sending, Escape, resolving, deleting and late or failed
// answers. Whatever the order, a finished request never takes the focus from someone writing, and no word they typed is lost.
import { BackendError, type CommentStore, type CommentThread } from "@molat/backend";
import { createEditor, findCommentThreads, type Doc, type Selection } from "@molat/engine";
import { afterEach, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import "../src/index.ts";
import type { MolatCommentPanel, MolatCommentPopover, MolatEditor } from "../src/index.ts";
import { cleanup, settle } from "./dom.ts";
import { caret, range } from "./editor.ts";

afterEach(cleanup);

const documentId = "doc-1";
const ben = { kind: "user", id: "ben" } as const;

/** Numbers from 0 to 1 that are the same for the same seed. */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** Lets every promise that can go on do so, and nothing else: requests wait until the run answers them. */
const flush = async () => {
  for (let turn = 0; turn < 4; turn++) await new Promise((resolve) => setImmediate(resolve));
};

/** Two threads, on "brave" and "Second"; the other words have none. */
const words = ["Hello", "brave", "world", "Second", "block"] as const;

interface Held {
  readonly name: string;
  /** The form it was sent from, and what was in its box then: with more written since, it may not end the visit. */
  readonly form: HTMLFormElement | null;
  readonly typed: string;
  answer(fails: boolean): void;
}

async function runOrder(seed: number): Promise<void> {
  const random = randomFrom(seed);
  const pick = <Item>(items: readonly Item[]): Item => items[Math.floor(random() * items.length)]!;
  const log: string[] = [];
  const fail = (what: string) => new Error(`${what}\nseed ${seed}\n${log.join("\n")}`);

  // The server: it answers on promises alone, so a seed always gives the same run.
  const threads = new Map<string, CommentThread>();
  const at = Date.UTC(2026, 0, 1);
  const ana = { kind: "user", id: "ana" } as const;
  const add = (anchor: CommentThread["anchor"], body: string): CommentThread => {
    const thread: CommentThread = { id: `thread-${threads.size + 1}`, documentId, anchor, isResolved: false, comments: [{ id: "c1", author: ana, body, createdAt: at }] };
    threads.set(thread.id, thread);
    return thread;
  };
  const brave = add({ quote: "brave", blockId: "p1" }, "On brave");
  const second = add({ quote: "Second", blockId: "p2" }, "On second");
  const deleted = new Set<string>();
  const held: Held[] = [];
  let isHolding = true;
  const focusedForm = () => document.activeElement?.closest("form") ?? null;
  const turn = async (name: string) => {
    if (!isHolding) return;
    const form = name.startsWith("get") ? null : focusedForm();
    await new Promise<void>((resolve, reject) =>
      held.push({ name, form, typed: form?.querySelector("textarea")?.value ?? "", answer: (fails) => (fails ? reject(new BackendError("offline", "no connection")) : resolve()) }),
    );
  };
  const change = (id: string, changed: (thread: CommentThread) => Partial<CommentThread>): CommentThread => {
    const thread = threads.get(id);
    if (!thread || deleted.has(id)) throw new BackendError("not-found", "no such thread");
    threads.set(id, { ...thread, ...changed(thread) });
    return threads.get(id)!;
  };
  const store: CommentStore = {
    list: async () => [...threads.values()].filter(({ id }) => !deleted.has(id)),
    get: async (id) => (await turn(`get ${id}`), deleted.has(id) ? null : threads.get(id)!),
    create: async (_document, anchor, body) => (await turn("create"), add(anchor, body)),
    reply: async (id, body) => (
      await turn(`reply ${id}`), change(id, ({ comments }) => ({ comments: [...comments, { id: `c${comments.length + 1}`, author: ana, body, createdAt: at }] })).comments.at(-1)!
    ),
    resolve: async (id, isResolved) => (await turn(`resolve ${id}`), void change(id, () => ({ isResolved }))),
  };

  const on = (thread: string) => [{ type: "comment", attrs: { thread } }];
  const doc: Doc = {
    blocks: [
      { id: "p1", type: "paragraph", content: [{ text: "Hello " }, { text: "brave", marks: on(brave.id) }, { text: " world" }] },
      { id: "p2", type: "paragraph", content: [{ text: "Second", marks: on(second.id) }, { text: " block" }] },
    ],
  };
  document.body.innerHTML = `<molat-editor></molat-editor><molat-comment-popover></molat-comment-popover><molat-comment-panel></molat-comment-panel>`;
  // happy-dom lays nothing out; the popover needs a box to open beside.
  const editor = Object.assign(createEditor({ doc, selection: caret("p1", 0) }), { rectOf: () => ({ x: 10, y: 10, width: 40, height: 16 }) });
  const element = document.querySelector<MolatEditor>("molat-editor")!;
  const popover = document.querySelector<MolatCommentPopover>("molat-comment-popover")!;
  const panel = document.querySelector<MolatCommentPanel>("molat-comment-panel")!;
  element.controller = popover.controller = panel.controller = editor;
  popover.store = panel.store = store;
  popover.documentId = panel.documentId = documentId;
  await settle();
  const surface = element.querySelector<HTMLElement>(".molat-editor-surface")!;
  const content = document.querySelector<HTMLElement>(".molat-comment-popover-content")!;
  const isInPopover = () => popover.isOpen && content.contains(document.activeElement);
  const text = () => editor.doc.blocks.map((block) => (block.content ?? []).map((run) => ("text" in run ? run.text : "")).join(""));
  const placeOf = (word: string) => {
    const index = text().findIndex((block) => block.includes(word));
    return index < 0 ? null : { blockId: `p${index + 1}`, from: text()[index]!.indexOf(word) };
  };
  const select = (selection: Selection) => {
    surface.focus();
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: selection, addToHistory: false });
  };
  const close = (reason: "escape-key" | "outside-press") => {
    const ui = document.querySelector("ui-popover.molat-comment-popover") as HTMLElement & { api: { setOpen(open: boolean, options: { reason: string }): boolean } };
    if (popover.isOpen) ui.api.setOpen(false, { reason });
  };
  const activeBox = () => (isInPopover() && document.activeElement instanceof HTMLTextAreaElement ? document.activeElement : null);

  /** Every word typed, and where: in a reply to a thread, or in a new comment on a word. */
  const typed: { readonly token: string; readonly form: Element; readonly thread: string | null; readonly word: string | null }[] = [];
  /** The forms whose new comment the store has. */
  const created = new Set<Element>();
  /** The word the open form for a new comment is on. */
  const wordOf = new WeakMap<Element, string>();
  const removed = new Set<string>();
  let expectedText = text();

  const steps: Record<string, () => void> = {
    open() {
      const word = pick(["brave", "Second"]);
      const place = placeOf(word);
      if (!place) return;
      close("outside-press");
      select(caret(place.blockId, place.from + 2));
      popover.start();
      log.push(`open the thread on ${word}`);
    },
    compose() {
      const word = pick(words);
      const place = placeOf(word);
      if (!place) return;
      close("outside-press");
      const [from, to] = [place.from, place.from + word.length];
      const isBackward = random() < 0.5;
      select(isBackward ? range(place.blockId, to, from) : range(place.blockId, from, to));
      popover.start();
      const form = content.querySelector("form[data-compose]");
      if (form) wordOf.set(form, word);
      log.push(`comment on ${word}${isBackward ? ", selected backwards" : ""}`);
    },
    type() {
      const box = activeBox();
      if (!box) return;
      const token = `[${typed.length}]`;
      box.value += token;
      box.dispatchEvent(new Event("input", { bubbles: true }));
      const form = box.closest("form")!;
      typed.push({ token, form, thread: box.closest<HTMLElement>("[data-thread]")?.dataset["thread"] ?? null, word: wordOf.get(form) ?? null });
      log.push(`type ${token}`);
    },
    send() {
      const box = activeBox();
      if (!box) return;
      log.push(`send ${box.value}`);
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    },
    escape() {
      if (!popover.isOpen) return;
      close("escape-key");
      log.push("Escape");
    },
    resolve() {
      const button = activeBox()?.closest("section")?.querySelector<HTMLButtonElement>('button[data-action="resolve"]:not([hidden])');
      if (!button || button.disabled) return;
      log.push(`${button.textContent} ${button.closest<HTMLElement>("[data-thread]")!.dataset["thread"]}`);
      button.click();
    },
  };
  /** What others do, and answers: none of it may take the focus from someone in the popover. */
  const events: Record<string, () => Held | null> = {
    answer() {
      const request = held.splice(random() < 0.5 ? 0 : Math.floor(random() * held.length), 1)[0];
      if (!request) return null;
      const fails = random() < 0.2;
      log.push(`${request.name} ${fails ? "fails" : "is answered"}`);
      if (!fails && request.name === "create") created.add(request.form!);
      request.answer(fails);
      return request;
    },
    delete() {
      // The thread being read, while a write is on its way too: deleted at any other time, it is simply gone.
      if (held.every(({ name }) => name.startsWith("get"))) return null;
      const id = held.findLast(({ name }) => name.startsWith("get"))?.name.slice("get ".length);
      if (!id || deleted.has(id)) return null;
      deleted.add(id);
      log.push(`thread ${id} is deleted`);
      return null;
    },
    remove() {
      if (random() < 0.5) return null;
      const word = pick(words);
      const place = placeOf(word);
      if (!place) return null;
      removed.add(word);
      editor.apply({ ops: [{ type: "remove_inline", blockId: place.blockId, offset: place.from, length: word.length }], actor: ben, addToHistory: false });
      expectedText = expectedText.map((block) => block.replace(word, ""));
      log.push(`Ben removes ${word}`);
      return null;
    },
  };

  const weighted = ["open", "open", "open", "compose", "type", "type", "type", "send", "send", "send", "escape", "resolve", "answer", "answer", "answer", "answer", "delete", "delete", "delete", "remove"];
  // Trouble comes from what happens while a request is on its way, so often the next step is one that lands there.
  const next: Record<string, readonly string[]> = { open: ["type", "delete"], compose: ["type"], type: ["send"], send: ["open", "type", "remove"], delete: ["answer"], answer: ["answer"] };
  let name = "";
  for (let step = 0; step < 40; step++) {
    name = name in next && random() < 0.6 ? pick(next[name]!) : pick(weighted);
    if (name in steps) {
      steps[name]!();
      await flush();
    } else {
      const before = isInPopover();
      const box = activeBox();
      const request = events[name]!();
      // Only a new comment or a Resolve may bring the person back to the text, and only with nothing more written.
      const mayEnd = request !== null && /^(create|resolve)/.test(request.name) && (box === null || box.value.trim() === "" || (request.form?.contains(box) && box.value === request.typed));
      await flush();
      if (before && !isInPopover() && !(mayEnd && document.activeElement === surface)) throw fail(`The focus left the popover for ${document.activeElement?.tagName} ${document.activeElement?.className}`);
      const { selection } = editor;
      if (before && !isInPopover() && !(selection.kind === "text" && selection.anchor.offset === selection.head.offset)) throw fail("Words are selected after a request ended the visit");
    }
    if (JSON.stringify(text()) !== JSON.stringify(expectedText)) throw fail(`The text changed: ${JSON.stringify(text())}`);
  }

  // Everything still on its way arrives, and then every word typed is on the server, once, or can be found again.
  isHolding = false;
  while (held.length > 0) {
    const request = held.shift()!;
    if (request.name === "create") created.add(request.form!);
    request.answer(false);
    await flush();
  }
  const sent = [...threads.values()].flatMap(({ comments }) => comments.map(({ body }) => body)).join("\n");
  const found: string[] = [];
  const look = () => {
    for (const box of content.querySelectorAll<HTMLTextAreaElement>("form:not([hidden]) textarea")) if (popover.isOpen) found.push(box.value);
  };
  look();
  for (const word of words) {
    const place = placeOf(word);
    if (!place) continue;
    for (const selection of [caret(place.blockId, place.from + 2), range(place.blockId, place.from, place.from + word.length)]) {
      close("escape-key");
      select(selection);
      if (popover.start()) look();
      await flush();
      look();
    }
  }
  close("escape-key");
  const anchored = new Set(findCommentThreads(editor.doc).map(({ thread }) => thread));
  for (const item of [...panel.querySelectorAll<HTMLElement>("button[data-thread]")].map((button) => button.dataset["thread"]!)) {
    if (anchored.has(item)) continue;
    panel.querySelector<HTMLElement>(`button[data-thread="${item}"]`)!.click();
    look();
    close("escape-key");
  }
  for (const { token, form, thread, word } of typed) {
    const times = sent.split(token).length - 1;
    if (times > 1) throw fail(`${token} was sent ${times} times`);
    if (times === 1 || found.some((value) => value.includes(token))) continue;
    // A comment never sent goes with its words, and a reply with its thread: there is nothing left to put them on.
    if (word !== null && removed.has(word) && !created.has(form)) continue;
    if (thread !== null && deleted.has(thread)) continue;
    throw fail(`${token} is lost`);
  }
}

/** Orders run in one test: well within its time limit. */
const batch = 20;
// Each order mounts an editor, so this runs a fifth of what a property over plain values does.
const orders = Math.ceil(propertyRuns() / 5);

test.each(Array.from({ length: Math.ceil(orders / batch) }, (_, index) => index * batch + 1))(
  "no order of events loses a typed word or takes the focus from someone writing (from seed %i)",
  async (first) => {
    for (let seed = first; seed < first + batch && seed <= orders; seed++) {
      await runOrder(seed);
      await cleanup();
    }
  },
);
