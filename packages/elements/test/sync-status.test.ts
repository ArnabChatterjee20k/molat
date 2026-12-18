// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import { MolatSyncStatus, type SyncStatusErrorCode, type SyncStatusSource, type SyncStatusValue } from "../src/index.ts";
import { ago } from "../src/sync-status.ts";
import { cleanup, settle } from "./dom.ts";

/** A provider whose members the test sets, then announces with `change()`. */
class FakeProvider implements SyncStatusSource {
  status: SyncStatusValue = "offline";
  pendingChanges = 0;
  lastSyncedAt: number | null = null;
  error: { code: string; message: string } | null = null;
  listeners = new Set<() => void>();

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  change(patch: Partial<Pick<FakeProvider, "status" | "pendingChanges" | "lastSyncedAt" | "error">> = {}): void {
    Object.assign(this, patch);
    for (const listener of [...this.listeners]) listener();
  }
}

async function mountBadge(provider: SyncStatusSource | null): Promise<MolatSyncStatus> {
  const element = document.createElement("molat-sync-status");
  if (provider) element.provider = provider;
  document.body.append(element);
  await settle();
  return element;
}

// ui-sdk may move the open tooltip out of the element, so read the text from the element itself.
const label = (element: MolatSyncStatus) => element.label;
const detail = (element: MolatSyncStatus) => element.detail;

afterEach(async () => {
  vi.useRealTimers();
  await cleanup();
});

describe("<molat-sync-status>", () => {
  test("renders nothing without a provider", async () => {
    const element = await mountBadge(null);
    expect(element.childElementCount).toBe(0);
    expect(element.textContent).toBe("");
  });

  test.each<[SyncStatusValue, number, string, string]>([
    ["offline", 0, "Offline", "Offline, changes are saved on this device"],
    ["offline", 1, "Offline", "Offline, 1 change saved on this device"],
    ["offline", 3, "Offline", "Offline, 3 changes saved on this device"],
    ["connecting", 2, "Syncing", "Connecting"],
    ["syncing", 1, "Syncing", "Syncing, 1 change left to send"],
    ["syncing", 4, "Syncing", "Syncing, 4 changes left to send"],
    ["syncing", 0, "Syncing", "Syncing"],
    ["synced", 0, "Synced", "Synced"],
  ])("%s with %i pending shows %s and its detail", async (status, pendingChanges, shownLabel, shownDetail) => {
    const provider = new FakeProvider();
    provider.status = status;
    provider.pendingChanges = pendingChanges;
    const element = await mountBadge(provider);
    expect(label(element)).toBe(shownLabel);
    expect(detail(element)).toBe(shownDetail);
    expect(element.querySelector(".molat-sync-badge")!.getAttribute("data-status")).toBe(status);
  });

  test.each<[SyncStatusErrorCode, string]>([
    ["read-only", "Read only, the server does not accept your edits"],
    ["unauthorized", "Signed out, sign in again to sync"],
    ["invalid-token", "Can't connect, the access token is not valid"],
    ["refused", "The server refused this device"],
    ["document-too-large", "Too large to sync, changes are kept on this device"],
    ["local-copy-unreadable", "The copy saved on this device can't be read"],
    ["local-copy-cleared", "The copy saved on this device was cleared, changes are no longer kept here"],
    ["storage-full", "Storage full"],
    ["storage-unavailable", "Storage unavailable, changes are not kept after a reload"],
  ])("error %s shows its own detail", async (code, shownDetail) => {
    const provider = new FakeProvider();
    provider.status = "error";
    provider.error = { code, message: "provider text" };
    const element = await mountBadge(provider);
    expect(label(element)).toBe("Error");
    expect(detail(element)).toBe(shownDetail);
    expect(element.querySelector(".molat-sync-badge")!.getAttribute("data-code")).toBe(code);
  });

  async function detailOfMessage(message: string): Promise<string> {
    const provider = new FakeProvider();
    provider.status = "error";
    provider.error = { code: "constructor", message };
    return detail(await mountBadge(provider));
  }

  test("an unknown error's message is trimmed, and an empty one falls back to Sync error", async () => {
    expect(await detailOfMessage("  spaced out \n")).toBe("spaced out");
    expect(await detailOfMessage("")).toBe("Sync error");
    expect(await detailOfMessage("  \t\n ")).toBe("Sync error");
  });

  test("a long unknown error message is cut to 200 characters with an ellipsis", async () => {
    const shown = await detailOfMessage("x".repeat(5000));
    expect(shown).toBe(`${"x".repeat(199)}…`);
    expect(shown.length).toBe(200);
    expect(await detailOfMessage("y".repeat(200))).toBe("y".repeat(200));
  });

  test("the cut never splits a surrogate pair", async () => {
    // A pair would straddle the cut: 198 letters, then pairs.
    const shown = await detailOfMessage(`${"a".repeat(198)}${"😀".repeat(50)}`);
    expect(shown).toBe(`${"a".repeat(198)}…`);
    expect(shown.length).toBeLessThanOrEqual(200);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(shown)).toBe(false);
  });

  test("an error code it doesn't know shows the provider's message", async () => {
    const provider = new FakeProvider();
    provider.status = "error";
    provider.error = { code: "constructor", message: "something new" };
    expect(detail(await mountBadge(provider))).toBe("something new");
  });

  test("synced shows how long ago, and rewrites it on a timer while in the page", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(1_000_000_000);
    const provider = new FakeProvider();
    provider.status = "synced";
    provider.lastSyncedAt = Date.now() - 2 * 60_000;
    const element = await mountBadge(provider);
    expect(detail(element)).toBe("Synced 2 min ago");
    vi.advanceTimersByTime(60_000);
    expect(detail(element)).toBe("Synced 3 min ago");
  });

  test("the timer stops when the element leaves the page and starts again when it returns", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(1_000_000_000);
    const provider = new FakeProvider();
    provider.status = "synced";
    provider.lastSyncedAt = Date.now();
    const element = await mountBadge(provider);
    element.remove();
    vi.advanceTimersByTime(10 * 60_000);
    expect(detail(element)).toBe("Synced just now");
    document.body.append(element);
    expect(detail(element)).toBe("Synced 10 min ago");
  });

  test("updates when the provider changes", async () => {
    const provider = new FakeProvider();
    const element = await mountBadge(provider);
    expect(label(element)).toBe("Offline");
    provider.change({ status: "syncing", pendingChanges: 2 });
    expect(label(element)).toBe("Syncing");
    expect(detail(element)).toBe("Syncing, 2 changes left to send");
    provider.change({ status: "error", error: { code: "storage-full", message: "" } });
    expect(label(element)).toBe("Error");
    expect(detail(element)).toBe("Storage full");
    provider.change({ status: "synced", error: null, pendingChanges: 0, lastSyncedAt: Date.now() });
    expect(label(element)).toBe("Synced");
    expect(element.querySelector(".molat-sync-badge")!.hasAttribute("data-code")).toBe(false);
  });

  test("unsubscribes when it leaves the page, and follows again when it returns", async () => {
    const provider = new FakeProvider();
    const element = await mountBadge(provider);
    expect(provider.listeners.size).toBe(1);
    element.remove();
    expect(provider.listeners.size).toBe(0);
    provider.status = "synced";
    document.body.append(element);
    expect(provider.listeners.size).toBe(1);
    expect(label(element)).toBe("Synced");
  });

  test("swapping the provider unsubscribes from the old one, and removing it clears the badge", async () => {
    const first = new FakeProvider();
    const second = new FakeProvider();
    second.status = "synced";
    const element = await mountBadge(first);
    element.provider = second;
    expect(first.listeners.size).toBe(0);
    expect(second.listeners.size).toBe(1);
    expect(label(element)).toBe("Synced");
    element.provider = null;
    expect(second.listeners.size).toBe(0);
    expect(element.childElementCount).toBe(0);
  });

  test("a provider set before the element is defined is picked up", async () => {
    const provider = new FakeProvider();
    provider.status = "synced";
    const tag = "early-sync-status";
    const element = document.createElement(tag) as MolatSyncStatus;
    element.provider = provider;
    document.body.append(element);
    customElements.define(tag, class extends MolatSyncStatus {});
    await settle();
    expect(provider.listeners.size).toBe(1);
    expect(label(element)).toBe("Synced");
  });
});

describe("ago", () => {
  test.each([
    [0, "just now"],
    [59_000, "just now"],
    [60_000, "1 min ago"],
    [59 * 60_000, "59 min ago"],
    [60 * 60_000, "1 h ago"],
    [23 * 3_600_000, "23 h ago"],
    [48 * 3_600_000, "2 d ago"],
    [-5000, "just now"],
  ])("%i ms is %s", (elapsed, text) => {
    expect(ago(elapsed)).toBe(text);
  });
});
