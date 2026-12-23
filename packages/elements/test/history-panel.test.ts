// @vitest-environment happy-dom
import { BackendError } from "@molat/backend";
import type { Doc } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import { HISTORY_RESTORE_EVENT, MAX_LISTED_VERSIONS, type DocumentHistory, type HistoryEntry, type HistoryRestoreDetail, type MolatHistoryPanel } from "../src/index.ts";
import { cleanup, settle } from "./dom.ts";

const commit = (n: number): string => n.toString(16).padStart(40, "0");
const entry = (n: number, subject: string, extra: Partial<HistoryEntry> = {}): HistoryEntry => ({
  commit: commit(n),
  authorName: "Ann Example",
  date: `2026-12-${String(10 + (n % 10)).padStart(2, "0")}T10:00:00Z`,
  subject,
  ...extra,
});

/** A store's history in memory: a restore adds a version on top, as the Git stores do. */
class FakeHistory implements DocumentHistory {
  entries: unknown[] = [entry(3, "Update notes"), entry(2, "Update notes", { actor: { kind: "agent", id: "helper", model: "m1" } }), entry(1, "Create notes")];
  listed: { documentId: string; limit: number | undefined }[] = [];
  restored: { documentId: string; commit: string; baseVersion: string | null }[] = [];
  restoreFailure: unknown = null;
  listFailure: unknown = null;

  async listHistory(documentId: string, options?: { readonly limit?: number }): Promise<readonly HistoryEntry[]> {
    this.listed.push({ documentId, limit: options?.limit });
    if (this.listFailure) throw this.listFailure;
    return this.entries as HistoryEntry[];
  }

  async restore(documentId: string, restoredCommit: string, baseVersion: string | null): Promise<{ readonly version: string }> {
    this.restored.push({ documentId, commit: restoredCommit, baseVersion });
    if (this.restoreFailure) throw this.restoreFailure;
    this.entries = [entry(100 + this.restored.length, `Restore notes to ${restoredCommit.slice(-1)}`), ...this.entries];
    return { version: `v${this.restored.length}` };
  }
}

async function settled(): Promise<void> {
  for (let round = 0; round < 6; round++) await settle();
}

async function mountPanel(history: DocumentHistory | null, documentId: string | null = "notes", version: string | null = "v0"): Promise<MolatHistoryPanel> {
  const panel = document.createElement("molat-history-panel");
  panel.history = history;
  panel.documentId = documentId;
  panel.version = version;
  document.body.append(panel);
  await settled();
  return panel;
}

const rows = (panel: MolatHistoryPanel) => [...panel.querySelectorAll<HTMLElement>(".molat-history-entry")];
const textOf = (row: HTMLElement, selector: string) => row.querySelector(selector)?.textContent ?? "";
const status = (panel: MolatHistoryPanel) => panel.querySelector(".molat-history-status")!.textContent;
// ui-sdk may move the open dialog out of the panel, so its parts are found in the page.
const confirmPart = (selector: string) => document.querySelector<HTMLElement>(`.molat-history-confirm ${selector}`)!;
const dialogOf = (panel: MolatHistoryPanel) => panel.querySelector("ui-alert-dialog") as HTMLElement & { open: boolean };

async function chooseRestore(row: HTMLElement): Promise<void> {
  row.querySelector<HTMLButtonElement>(".molat-history-restore")!.click();
  await settled();
}

afterEach(async () => {
  await cleanup();
});

describe("<molat-history-panel>", () => {
  test("lists the versions newest first, with subject, author and date, asking for at most 50", async () => {
    const history = new FakeHistory();
    const panel = await mountPanel(history);
    expect(history.listed).toEqual([{ documentId: "notes", limit: MAX_LISTED_VERSIONS }]);
    const shown = rows(panel);
    expect(shown.map((row) => row.dataset.commit)).toEqual([commit(3), commit(2), commit(1)]);
    expect(shown.map((row) => textOf(row, ".molat-history-subject"))).toEqual(["Update notes", "Update notes", "Create notes"]);
    expect(shown.map((row) => textOf(row, ".molat-history-author"))).toEqual(["Ann Example", "helper (m1)", "Ann Example"]);
    expect(shown[0]!.querySelector("time")!.getAttribute("datetime")).toBe("2026-12-13T10:00:00.000Z");
    expect(panel.versions.map((version) => version.commit)).toEqual([commit(3), commit(2), commit(1)]);
    expect(status(panel)).toBe("");
  });

  test("shows text from the repository as text, on one short line, without splitting a character", async () => {
    const history = new FakeHistory();
    history.entries = [entry(1, `<img src=x onerror="alert(1)">\nsecond line`, { authorName: "<b>Bold</b>" }), entry(2, `${"a".repeat(118)}😀${"b".repeat(10)}`), entry(3, "x", { date: "not a date" })];
    const panel = await mountPanel(history);
    expect(panel.querySelector("img, b")).toBeNull();
    const [markup, long, undated] = rows(panel);
    expect(textOf(markup!, ".molat-history-subject")).toBe(`<img src=x onerror="alert(1)"> second line`);
    expect(textOf(markup!, ".molat-history-author")).toBe("<b>Bold</b>");
    expect(textOf(long!, ".molat-history-subject")).toBe(`${"a".repeat(118)}…`);
    expect(textOf(undated!, "time")).toBe("Unknown date");
    expect(undated!.querySelector("time")!.hasAttribute("datetime")).toBe(false);
  });

  test("skips answers that aren't versions, repeats, and anything past 50", async () => {
    const history = new FakeHistory();
    history.entries = [null, { commit: 5 }, "text", entry(1, "one"), entry(1, "one again"), ...Array.from({ length: 70 }, (_, n) => entry(n + 2, `v${n}`))];
    const panel = await mountPanel(history);
    // The first 50 answers are read: three aren't versions and one repeats.
    expect(rows(panel)).toHaveLength(MAX_LISTED_VERSIONS - 4);
    expect(rows(panel)[0]!.dataset.commit).toBe(commit(1));
  });

  test("says when there are no versions, or they can't be loaded, and shows nothing without a store or a document", async () => {
    const empty = new FakeHistory();
    empty.entries = [];
    expect(status(await mountPanel(empty))).toBe("No saved versions yet.");
    const failing = new FakeHistory();
    failing.listFailure = new BackendError("unavailable", "down");
    expect(status(await mountPanel(failing))).toBe("The versions can't be loaded right now.");
    const unset = new FakeHistory();
    const panel = await mountPanel(unset, null);
    expect(unset.listed).toEqual([]);
    expect(rows(panel)).toEqual([]);
    expect(status(panel)).toBe("");
  });

  test("an answer for a document the panel no longer shows is dropped", async () => {
    let answerFirst!: (entries: readonly HistoryEntry[]) => void;
    const history: DocumentHistory = {
      listHistory: (documentId) => (documentId === "first" ? new Promise<readonly HistoryEntry[]>((resolve) => (answerFirst = resolve)) : Promise.resolve([entry(9, "second document")])),
      restore: () => Promise.reject(new Error("not used")),
    };
    const panel = await mountPanel(history, "first");
    panel.documentId = "second";
    await settled();
    answerFirst([entry(8, "first document")]);
    await settled();
    expect(rows(panel).map((row) => textOf(row, ".molat-history-subject"))).toEqual(["second document"]);
  });

  test("versions of the previous document leave the page as soon as the document changes", async () => {
    const history = new FakeHistory();
    const panel = await mountPanel(history);
    let answer!: (entries: readonly HistoryEntry[]) => void;
    history.listHistory = () => new Promise<readonly HistoryEntry[]>((resolve) => (answer = resolve));
    panel.documentId = "other";
    expect(rows(panel)).toEqual([]);
    expect(status(panel)).toBe("Loading versions…");
    answer([entry(5, "Other document")]);
    await settled();
    expect(rows(panel).map((row) => textOf(row, ".molat-history-subject"))).toEqual(["Other document"]);
  });

  test("Restore asks first; confirming saves the version on top of the loaded one, reports it and lists the new version", async () => {
    const history = new FakeHistory();
    const panel = await mountPanel(history);
    const reported: HistoryRestoreDetail[] = [];
    panel.addEventListener(HISTORY_RESTORE_EVENT, (event) => reported.push((event as CustomEvent<HistoryRestoreDetail>).detail));
    const kept = rows(panel)[1]!;

    await chooseRestore(kept);
    expect(dialogOf(panel).open).toBe(true);
    expect(history.restored).toEqual([]);
    expect(confirmPart(".molat-history-confirm-description").textContent).toContain("“Update notes”");

    confirmPart(".molat-history-confirm-restore button").click();
    await settled();
    expect(history.restored).toEqual([{ documentId: "notes", commit: commit(2), baseVersion: "v0" }]);
    expect(reported).toEqual([{ documentId: "notes", commit: commit(2), version: "v1" }]);
    expect(panel.version).toBe("v1");
    expect(dialogOf(panel).open).toBe(false);
    expect(rows(panel).map((row) => textOf(row, ".molat-history-subject"))[0]).toBe("Restore notes to 2");
    // The rows already shown stay the same elements, so the button the question came from is still in the page.
    expect(rows(panel)[2]).toBe(kept);
  });

  test("a restore the store refuses keeps the question open with the reason, and changes nothing", async () => {
    const history = new FakeHistory();
    history.restoreFailure = new BackendError("conflict", "the document changed since it was loaded");
    const panel = await mountPanel(history);
    let reports = 0;
    panel.addEventListener(HISTORY_RESTORE_EVENT, () => reports++);

    await chooseRestore(rows(panel)[2]!);
    confirmPart(".molat-history-confirm-restore button").click();
    await settled();
    expect(history.restored).toHaveLength(1);
    expect(dialogOf(panel).open).toBe(true);
    expect(confirmPart(".molat-history-error").textContent).toBe("The document changed since it was loaded. Load it again, then restore this version.");
    expect(reports).toBe(0);
    expect(panel.version).toBe("v0");
  });

  test("a document switched to while a restore is saved closes the question and leaves the new document as it is", async () => {
    const history = new FakeHistory();
    const panel = await mountPanel(history);
    const reported: HistoryRestoreDetail[] = [];
    panel.addEventListener(HISTORY_RESTORE_EVENT, (event) => reported.push((event as CustomEvent<HistoryRestoreDetail>).detail));
    let finish!: () => void;
    const restore = history.restore.bind(history);
    history.restore = (documentId, restoredCommit, baseVersion) => new Promise((resolve) => (finish = () => resolve(restore(documentId, restoredCommit, baseVersion))));

    await chooseRestore(rows(panel)[1]!);
    confirmPart(".molat-history-confirm-restore button").click();
    await settled();
    expect(dialogOf(panel).open).toBe(true);

    panel.documentId = "other";
    panel.version = "other-v0";
    expect(dialogOf(panel).open).toBe(false);
    finish();
    await settled();
    expect(history.restored).toEqual([{ documentId: "notes", commit: commit(2), baseVersion: "v0" }]);
    expect(reported).toEqual([]);
    expect(panel.version).toBe("other-v0");
    expect(dialogOf(panel).open).toBe(false);
    expect(history.listed.map((listed) => listed.documentId)).toEqual(["notes", "other"]);

    // A restore chosen now is about the document shown, from its own list.
    await chooseRestore(rows(panel)[0]!);
    expect(dialogOf(panel).open).toBe(true);
    expect(confirmPart(".molat-history-error").textContent).toBe("");
  });

  test("a restore that closes the question doesn't wait for the list to load again", async () => {
    const history = new FakeHistory();
    const panel = await mountPanel(history);
    await chooseRestore(rows(panel)[2]!);
    history.listHistory = () => new Promise<readonly HistoryEntry[]>(() => {});
    confirmPart(".molat-history-confirm-restore button").click();
    await settled();
    expect(history.restored).toHaveLength(1);
    expect(panel.version).toBe("v1");
    expect(dialogOf(panel).open).toBe(false);
  });

  test("Cancel restores nothing", async () => {
    const history = new FakeHistory();
    const panel = await mountPanel(history);
    await chooseRestore(rows(panel)[0]!);
    confirmPart("ui-alert-dialog-close:not([value]) button").click();
    await settled();
    expect(dialogOf(panel).open).toBe(false);
    expect(history.restored).toEqual([]);
  });

  test("a history without restore lists the versions without Restore buttons", async () => {
    const versions = new FakeHistory();
    const panel = await mountPanel({ listHistory: (documentId, options) => versions.listHistory(documentId, options) });
    expect(rows(panel)).toHaveLength(3);
    expect(textOf(rows(panel)[0]!, ".molat-history-subject")).toBe("Update notes");
    expect(panel.querySelector(".molat-history-restore")).toBeNull();
  });

  test("Refresh reads the versions again", async () => {
    const history = new FakeHistory();
    const panel = await mountPanel(history);
    history.entries = [entry(7, "Edited in Obsidian"), ...history.entries];
    panel.querySelector<HTMLButtonElement>(".molat-history-refresh button")!.click();
    await settled();
    expect(history.listed).toHaveLength(2);
    expect(textOf(rows(panel)[0]!, ".molat-history-subject")).toBe("Edited in Obsidian");
  });

  describe("what a version changed", () => {
    const text = (value: string): Doc => ({ blocks: [{ id: "a", type: "paragraph", content: [{ text: value }] }] });
    /** A store that can also read a past version. */
    class ReadableHistory extends FakeHistory {
      docs = new Map<string, Doc>([[commit(1), text("one")], [commit(2), text("one two")], [commit(3), text("one two <b>three</b>")]]);
      loaded: string[] = [];
      loadFailure: unknown = null;
      async loadAt(_documentId: string, wanted: string): Promise<{ readonly doc: Doc } | null> {
        this.loaded.push(wanted);
        if (this.loadFailure) throw this.loadFailure;
        const doc = this.docs.get(wanted);
        return doc ? { doc } : null;
      }
    }
    const button = (row: HTMLElement) => row.querySelector<HTMLButtonElement>(".molat-history-changes-button")!;
    const changes = (row: HTMLElement) => [...row.querySelectorAll<HTMLElement>(".molat-history-change")].map((change) => change.innerHTML.replace(/<\/?span[^>]*>/g, "|"));
    const message = (row: HTMLElement) => textOf(row, ".molat-history-changes-status");
    async function press(row: HTMLElement): Promise<void> {
      button(row).click();
      await settled();
    }

    test("Changes compares a version with the one before it, once, and shows its text as text", async () => {
      const history = new ReadableHistory();
      const [newest, , first] = rows(await mountPanel(history));
      expect(button(newest!).getAttribute("aria-label")).toMatch(/^Changes in the version from /);
      await press(newest!);
      expect(button(newest!).getAttribute("aria-expanded")).toBe("true");
      expect(history.loaded).toEqual([commit(2), commit(3)]);
      expect(changes(newest!)).toEqual(["|Changed Text||one two<ins> &lt;b&gt;three&lt;/b&gt;</ins>|"]);
      await press(newest!);
      await press(newest!);
      expect(history.loaded).toHaveLength(2);

      await press(first!);
      expect(changes(first!)).toEqual(["|Added Text||<ins>one</ins>|"]);
    });

    test("a store that can't read past versions has no Changes button", async () => {
      expect(button(rows(await mountPanel(new FakeHistory()))[0]!)).toBeNull();
    });

    test("someone who may only read gets Changes without Restore", async () => {
      const panel = await mountPanel({ listHistory: async () => [entry(1, "First")], loadAt: async () => null });
      expect(panel.querySelector(".molat-history-changes-button")).not.toBeNull();
      expect(panel.querySelector(".molat-history-restore")).toBeNull();
    });

    test("a failure says so, and opening it again tries again", async () => {
      const history = new ReadableHistory();
      history.loadFailure = new BackendError("offline", "away");
      const [newest] = rows(await mountPanel(history));
      await press(newest!);
      expect(message(newest!)).toMatch(/^The changes can't be loaded right now/);
      history.loadFailure = null;
      await press(newest!);
      await press(newest!);
      expect(message(newest!)).toBe("");
      expect(changes(newest!)).toHaveLength(1);
    });

    test("says when nothing visible changed, the document was deleted, or there is nothing listed to compare with", async () => {
      const history = new ReadableHistory();
      history.docs.set(commit(3), text("one two"));
      history.docs.delete(commit(2));
      const [newest, middle] = rows(await mountPanel(history));
      await press(middle!);
      expect(message(middle!)).toBe("The document was deleted in this version.");
      history.docs.set(commit(2), text("one two"));
      await press(newest!);
      expect(message(newest!)).toBe("No visible changes.");

      const full = new ReadableHistory();
      full.entries = Array.from({ length: MAX_LISTED_VERSIONS }, (_, n) => entry(n + 1, `v${n}`));
      const oldest = rows(await mountPanel(full)).at(-1)!;
      await press(oldest);
      expect(message(oldest)).toMatch(/^This is the oldest version listed/);
      expect(full.loaded).toEqual([]);
    });
  });
});
