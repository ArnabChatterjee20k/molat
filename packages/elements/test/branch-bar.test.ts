// @vitest-environment happy-dom
import { BackendError } from "@molat/backend";
import { afterEach, expect, test } from "vitest";
import "../src/index.ts";
import type { DocumentBranch, MolatBranchBar, ProposedChanges } from "../src/index.ts";
import { cleanup, settle } from "./dom.ts";

afterEach(cleanup);

async function settled(): Promise<void> {
  for (let round = 0; round < 6; round++) await settle();
}

async function mountBar(branch: DocumentBranch | null): Promise<MolatBranchBar> {
  const bar = document.createElement("molat-branch-bar");
  bar.branch = branch;
  document.body.append(bar);
  await settled();
  return bar;
}

// ui-sdk may move the open popover out of the bar, so its parts are found in the page.
const part = <E extends HTMLElement>(selector: string): E => document.querySelector<E>(selector)!;
const trigger = () => part<HTMLButtonElement>(".molat-branch-trigger");
const link = () => part<HTMLAnchorElement>(".molat-branch-link");
const input = () => part<HTMLInputElement>(".molat-branch-input");
const error = () => part(".molat-branch-error").textContent;
const isOpen = () => part<HTMLElement & { open: boolean }>("ui-popover").open;

async function open(): Promise<void> {
  trigger().click();
  await settled();
}

async function submit(text: string): Promise<void> {
  input().value = text;
  input().dispatchEvent(new Event("input", { bubbles: true }));
  part("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await settled();
}

const onMain = (start: DocumentBranch["start"]): DocumentBranch => ({ name: "main", into: "main", suggestedName: "ann/notes", start: start!, propose: async () => ({ number: 1, url: "https://example.com/1", isNew: true }) });
const onOwn = (propose: DocumentBranch["propose"]): DocumentBranch => ({ name: "ann/notes", into: "main", start: async () => {}, propose: propose! });

test("shows the branch, and only the step that fits it", async () => {
  const bar = await mountBar(null);
  expect(bar.hidden).toBe(true);
  bar.branch = onMain(async () => {});
  expect(bar.hidden).toBe(false);
  expect(part('[data-slot="name"]').textContent).toBe("main");
  expect(trigger().textContent).toBe("Start a branch");
  bar.branch = onOwn(async () => ({ number: 1, url: "https://example.com/1", isNew: true }));
  expect(part('[data-slot="name"]').textContent).toBe("ann/notes");
  expect(trigger().textContent).toBe("Propose changes");
  for (const name of ["main", "other"]) {
    bar.branch = { name, into: "main" };
    expect(trigger().hidden).toBe(true);
  }
  bar.branch = { name: `<b>${"x".repeat(500)}`, into: "main" };
  expect(bar.querySelector("b")).toBeNull();
  expect(part('[data-slot="name"]').textContent).toHaveLength(60);
});

test("starts the branch by the offered or typed name, with dashes for spaces", async () => {
  const started: string[] = [];
  await mountBar(onMain(async (name) => void started.push(name)));
  await open();
  expect(input().value).toBe("ann/notes");
  for (const [typed, problem] of [["  ", "Enter a name for the branch."], ["main", "Others read main. Enter another name."]] as const) {
    await submit(typed);
    expect(error()).toBe(problem);
    expect(input().getAttribute("aria-invalid")).toBe("true");
  }
  expect(started).toEqual([]);
  await submit(" my new  text ");
  expect(started).toEqual(["my-new-text"]);
  expect(isOpen()).toBe(false);
});

test("proposes once while it runs, then shows the link in the button's place, with the focus", async () => {
  const titles: string[] = [];
  let answer!: (proposed: ProposedChanges) => void;
  await mountBar(onOwn((title) => (titles.push(title), new Promise((resolve) => (answer = resolve)))));
  await open();
  await submit("");
  expect(error()).toBe("Enter a title for your changes.");
  await submit("Better notes");
  expect(part(".molat-branch-submit").textContent).toBe("Proposing…");
  await submit("Better notes");
  expect(titles).toEqual(["Better notes"]);
  input().focus();
  answer({ number: 7, url: "https://github.com/acme/vault/pull/7", isNew: false });
  await settled();
  expect(isOpen()).toBe(false);
  expect([link().textContent, link().href, link().hidden, trigger().hidden]).toEqual(["Pull request #7", "https://github.com/acme/vault/pull/7", false, true]);
  expect(document.activeElement).toBe(link());
  expect(part('[role="status"]').textContent).toBe("Pull request #7 was open already, and has your changes.");
});

test("says in plain words why it didn't work, keeps the question open with what was typed, and works again", async () => {
  let failure: unknown = null;
  await mountBar(onOwn(async () => {
    if (failure) throw failure;
    return { number: 2, url: "https://example.com/2", isNew: true };
  }));
  await open();
  const cases = [["invalid", /^There is nothing to propose/], ["forbidden", /permission/], ["conflict", /changed the document first/], ["offline", /offline/], ["rate-limited", /few minutes/]] as const;
  for (const [kind, words] of cases) {
    failure = new BackendError(kind, "secret detail");
    await submit("A title");
    expect(error()).toMatch(words);
    expect([isOpen(), input().value, link().hidden]).toEqual([true, "A title", true]);
  }
  failure = null;
  await submit("A title");
  expect([error(), link().textContent]).toEqual(["", "Pull request #2"]);
});

test("doesn't link to an address that isn't https", async () => {
  for (const url of ["javascript:alert(1)", "http://example.com/1", "https&#58;//example.com"]) {
    await mountBar(onOwn(async () => ({ number: 1, url, isNew: true })));
    await open();
    await submit("A title");
    expect([link().hidden, link().hasAttribute("href"), error()]).toEqual([true, false, "The changes can't be proposed right now. Try again."]);
    await cleanup();
  }
});

test("an answer for a branch the document has left isn't shown", async () => {
  let answer!: (proposed: ProposedChanges) => void;
  const bar = await mountBar(onOwn(() => new Promise((resolve) => (answer = resolve))));
  await open();
  await submit("A title");
  bar.branch = { ...onOwn(async () => ({ number: 1, url: "https://example.com/1", isNew: true })), name: "bo/notes" };
  answer({ number: 7, url: "https://example.com/7", isNew: true });
  await settled();
  expect([link().hidden, trigger().hidden, isOpen(), part(".molat-branch-submit").textContent]).toEqual([true, false, false, "Propose"]);
});
