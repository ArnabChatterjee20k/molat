import "fake-indexeddb/auto";
import { BackendError, defaultMaxUpdateBytes, type ChannelLimits, type ChannelStatus, type UpdateChannel, type UpdatesSince } from "@molat/backend";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { clearLocalCopy, LocalStore, LocalStoreError, reencryptLocalData } from "../src/local-store.ts";
import { withLocalCopy, type LocalCopyChannel, type LocalCopyOptions } from "../src/local-copy.ts";

let databaseCount = 0;
const opened: LocalCopyChannel[] = [];

afterEach(() => {
  for (const copy of opened.splice(0)) copy.close();
});

function newDatabaseName(): string {
  return `agent-local-copy-${++databaseCount}`;
}

/** A backend channel the tests drive by hand: online or not, with a limit, and with what it has stored. */
class FakeChannel implements UpdateChannel {
  status: ChannelStatus = { state: "offline" };
  limits: ChannelLimits | undefined;
  readonly sent: Uint8Array[] = [];
  stored: Uint8Array[] = [];
  /** The one cursor `loadSince` accepts besides null. */
  validCursor = "c1";
  private readonly statusListeners = new Set<(status: ChannelStatus) => void>();
  private readonly liveListeners = new Set<(updates: readonly Uint8Array[]) => void>();

  constructor(maxUpdateBytes?: number) {
    if (maxUpdateBytes !== undefined) this.limits = { maxUpdateBytes };
  }

  setState(state: ChannelStatus["state"]): void {
    this.status = { ...this.status, state };
    for (const listener of [...this.statusListeners]) listener(this.status);
  }

  emit(updates: readonly Uint8Array[]): void {
    for (const listener of [...this.liveListeners]) listener(updates);
  }

  onStatus(listener: (status: ChannelStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  async send(update: Uint8Array): Promise<void> {
    if (this.status.state !== "online") throw new BackendError("offline", "not connected");
    const limit = this.limits?.maxUpdateBytes;
    if (limit !== undefined && update.byteLength > limit) throw new BackendError("too-large", "over the limit");
    this.sent.push(update);
    this.stored.push(update);
  }

  subscribe(listener: (updates: readonly Uint8Array[]) => void): () => void {
    this.liveListeners.add(listener);
    return () => {
      this.liveListeners.delete(listener);
    };
  }

  async loadSince(cursor: string | null): Promise<UpdatesSince> {
    if (cursor !== null && cursor !== this.validCursor) throw new BackendError("invalid", "not a cursor of this document");
    return { updates: [...this.stored], cursor: this.validCursor };
  }

  close(): void {
    this.setState("closed");
  }
}

/** Delivers a message to every other instance with the same name, later, as the browser does. */
class FakeBroadcastChannel {
  static readonly instances = new Map<string, Set<FakeBroadcastChannel>>();
  onmessage: ((event: MessageEvent) => void) | null = null;
  private readonly name: string;

  constructor(name: string) {
    this.name = name;
    const peers = FakeBroadcastChannel.instances.get(name) ?? new Set<FakeBroadcastChannel>();
    peers.add(this);
    FakeBroadcastChannel.instances.set(name, peers);
  }

  postMessage(data: unknown): void {
    for (const peer of FakeBroadcastChannel.instances.get(this.name) ?? []) {
      if (peer !== this) setTimeout(() => peer.onmessage?.({ data } as MessageEvent), 0);
    }
  }

  close(): void {
    FakeBroadcastChannel.instances.get(this.name)?.delete(this);
  }
}

const fakeBroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel;

async function open(channel: UpdateChannel, options: Partial<LocalCopyOptions> = {}): Promise<LocalCopyChannel> {
  const copy = await withLocalCopy(channel, { documentId: "doc", indexedDB, databaseName: newDatabaseName(), BroadcastChannel: null, ...options });
  opened.push(copy);
  return copy;
}

/** One update per text, from one document being edited in turn. */
function editsOf(texts: string[]): Uint8Array[] {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(update));
  const text = doc.getText("t");
  for (const part of texts) text.insert(text.length, part);
  return updates;
}

/** A document given `count` entries in one edit, and the updates it makes from there on. */
function documentWithLines(count: number): { doc: Y.Doc; updates: Uint8Array[] } {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(update));
  doc.transact(() => {
    for (let i = 0; i < count; i++) doc.getMap("lines").set(`line-${i}`, `text ${i}`);
  });
  return { doc, updates };
}

function textOf(updates: readonly Uint8Array[]): string {
  const doc = new Y.Doc();
  for (const update of updates) Y.applyUpdate(doc, update);
  return doc.getText("t").toString();
}

async function waitFor(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("withLocalCopy: sending under the limit", () => {
  it("catches up after many small offline edits in updates that are each under the limit", async () => {
    const channel = new FakeChannel(2000);
    const copy = await open(channel);
    const texts = Array.from({ length: 30 }, (_, i) => String(i % 10).repeat(200));
    for (const update of editsOf(texts)) await expect(copy.send(update)).rejects.toMatchObject({ kind: "offline" });
    expect(copy.copyStatus.unsentCount).toBe(30);

    channel.setState("online");
    await waitFor(() => copy.copyStatus.unsentCount === 0, "the catch-up to finish");
    expect(channel.sent.length).toBeGreaterThanOrEqual(3);
    expect(channel.sent.length).toBeLessThan(30);
    expect(channel.sent.every((update) => update.byteLength <= 2000)).toBe(true);
    expect(textOf(channel.sent)).toBe(texts.join(""));
  });

  it("sends one large edit in parts under the limit, before the edits made after it", async () => {
    const channel = new FakeChannel(1000);
    channel.setState("online");
    const copy = await open(channel);
    const { doc, updates } = documentWithLines(200);
    const large = updates.at(-1)!;
    expect(large.byteLength).toBeGreaterThan(3000);
    expect(copy.checkUpdate(large)).toBeNull();
    doc.getText("t").insert(0, "after");

    await Promise.all(updates.map((update) => copy.send(update)));
    expect(channel.sent.length).toBeGreaterThan(3);
    expect(channel.sent.every((update) => update.byteLength <= 1000)).toBe(true);
    expect(copy.copyStatus).toMatchObject({ isSendingStopped: false, unsentCount: 0 });
    // Each part can be applied when it arrives: nothing waits for a later one.
    const peer = new Y.Doc();
    for (const update of channel.sent) {
      Y.applyUpdate(peer, update);
      expect(peer.store.pendingStructs).toBeNull();
    }
    expect(peer.getMap("lines").toJSON()).toEqual(doc.getMap("lines").toJSON());
    expect(peer.getText("t").toString()).toBe("after");
  });

  it("keeps an update that is over the limit on its own: it is never sent, and sending stops", async () => {
    const channel = new FakeChannel(1000);
    channel.setState("online");
    const copy = await open(channel);
    const [first, big, last] = editsOf(["small", "x".repeat(1500), "after"]);

    await copy.send(first!);
    await expect(copy.send(big!)).rejects.toMatchObject({ kind: "too-large" });
    expect(copy.copyStatus).toMatchObject({ isSendingStopped: true, oversizedCount: 1, unsentCount: 1 });
    expect(copy.status.error?.kind).toBe("too-large");
    // Later edits depend on it, so they are kept and not sent either.
    await expect(copy.send(last!)).rejects.toMatchObject({ kind: "too-large" });
    expect(channel.sent).toEqual([first]);

    const exported = await copy.exportLocalCopy();
    expect(textOf([exported.update])).toBe("small" + "x".repeat(1500) + "after");
  });

  it("stops at a stored update that is over a limit the backend lowered since, after sending what comes before it", async () => {
    const name = newDatabaseName();
    const before = new FakeChannel(5000);
    const first = await open(before, { databaseName: name });
    const [small, big, after] = editsOf(["small", "y".repeat(2000), "after"]);
    for (const update of [small!, big!, after!]) await expect(first.send(update)).rejects.toMatchObject({ kind: "offline" });
    first.close();

    const channel = new FakeChannel(1000);
    const copy = await open(channel, { databaseName: name });
    expect(copy.copyStatus).toMatchObject({ unsentCount: 3, oversizedCount: 1, maxUpdateBytes: 1000 });
    channel.setState("online");
    await waitFor(() => copy.copyStatus.isSendingStopped, "sending to stop");
    expect(channel.sent).toEqual([small]);
    expect(copy.status.error?.kind).toBe("too-large");
    expect(copy.copyStatus.unsentCount).toBe(2);
  });

  it("sends the small offline edits queued before an oversized one once online, then stops at it", async () => {
    const channel = new FakeChannel(1000);
    const copy = await open(channel);
    const [first, second, big] = editsOf(["one", "two", "z".repeat(1500)]);
    // All three are queued while offline; the oversized one stops sending as soon as it is stored.
    for (const update of [first!, second!]) await expect(copy.send(update)).rejects.toMatchObject({ kind: "offline" });
    await expect(copy.send(big!)).rejects.toMatchObject({ kind: "offline" });
    expect(copy.copyStatus).toMatchObject({ isSendingStopped: true, unsentCount: 3 });

    channel.setState("online");
    await waitFor(() => copy.copyStatus.unsentCount === 1, "the edits before the oversized one to be sent");
    expect(textOf(channel.sent)).toBe("onetwo");
    expect(channel.sent.some((update) => update.byteLength > 1000)).toBe(false);
    expect(copy.copyStatus).toMatchObject({ isSendingStopped: true, oversizedCount: 1, unsentCount: 1 });
  });

  it("sends nothing over the limit when the backend answers too-large, and keeps the copy", async () => {
    const channel = new FakeChannel();
    channel.setState("online");
    // The channel states no limit, but refuses updates over 1000 bytes.
    const refusing: UpdateChannel = {
      get status() {
        return channel.status;
      },
      onStatus: (listener) => channel.onStatus(listener),
      send: async (update) => {
        if (update.byteLength > 1000) throw new BackendError("too-large", "message too big");
        await channel.send(update);
      },
      subscribe: (listener) => channel.subscribe(listener),
      loadSince: (cursor) => channel.loadSince(cursor),
      close: () => channel.close(),
    };
    const copy = await open(refusing);
    const [big] = editsOf(["z".repeat(1500)]);
    await expect(copy.send(big!)).rejects.toMatchObject({ kind: "too-large" });
    expect(channel.sent).toHaveLength(0);
    expect(copy.copyStatus).toMatchObject({ isSendingStopped: true, unsentCount: 1 });
  });
});

describe("withLocalCopy: a too-large refusal from the backend", () => {
  /** States a limit of 2000 bytes but refuses anything over 1000, counting every attempt. */
  function refusingChannel(): { channel: FakeChannel; attempts: () => number } {
    let attempts = 0;
    const channel = new FakeChannel(2000);
    channel.setState("online");
    channel.send = async () => {
      attempts += 1;
      throw new BackendError("too-large", "message too big");
    };
    return { channel, attempts: () => attempts };
  }

  it("stops sending for good: later sends, a reconnect and a reopen never retry the refused update", async () => {
    const name = newDatabaseName();
    const { channel, attempts } = refusingChannel();
    const copy = await open(channel, { databaseName: name });
    const [refused, after, over] = editsOf(["r".repeat(1500), "after", "o".repeat(3000)]);
    await expect(copy.send(refused!)).rejects.toMatchObject({ kind: "too-large" });
    expect(attempts()).toBe(1);

    // An update over the local limit joins the queue: the refusal still holds.
    await expect(copy.send(over!)).rejects.toMatchObject({ kind: "too-large" });
    await expect(copy.send(after!)).rejects.toMatchObject({ kind: "too-large" });
    channel.setState("offline");
    channel.setState("online");
    await sleep(50);
    expect(attempts()).toBe(1);
    copy.close();

    const again = refusingChannel();
    const reopened = await open(again.channel, { databaseName: name });
    await sleep(50);
    expect(reopened.copyStatus).toMatchObject({ isSendingStopped: true, unsentCount: 3 });
    expect(again.attempts()).toBe(0);
    await expect(reopened.send(after!)).rejects.toMatchObject({ kind: "too-large" });
    expect(again.attempts()).toBe(0);
  });
});

describe("withLocalCopy: checking each edit", () => {
  it("checks edits offline against the last limit the backend stated, kept with the copy", async () => {
    const name = newDatabaseName();
    const first = await open(new FakeChannel(1000), { databaseName: name });
    first.close();

    const offline = new FakeChannel();
    const copy = await open(offline, { databaseName: name });
    expect(copy.copyStatus.maxUpdateBytes).toBe(1000);
    expect(copy.checkUpdate(new Uint8Array(1001))?.kind).toBe("too-large");
    expect(copy.checkUpdate(new Uint8Array(1000))).toBeNull();

    // An edit over the limit made offline is flagged and kept, not dropped.
    const [big] = editsOf(["w".repeat(1500)]);
    await expect(copy.send(big!)).rejects.toMatchObject({ kind: "too-large" });
    expect(copy.copyStatus).toMatchObject({ oversizedCount: 1, unsentCount: 1, isSendingStopped: true });
    offline.setState("online");
    await sleep(30);
    expect(offline.sent).toHaveLength(0);
  });

  it("uses defaultMaxUpdateBytes until a limit has been learned", async () => {
    const copy = await open(new FakeChannel());
    expect(copy.copyStatus.maxUpdateBytes).toBe(defaultMaxUpdateBytes);
    expect(copy.checkUpdate(new Uint8Array(defaultMaxUpdateBytes + 1))?.kind).toBe("too-large");
    expect(copy.checkUpdate(new Uint8Array(defaultMaxUpdateBytes))).toBeNull();
  });

  it("learns the limit the channel states once connected", async () => {
    const channel = new FakeChannel();
    const copy = await open(channel);
    channel.status = { state: "online", limits: { maxUpdateBytes: 300 } };
    expect(copy.checkUpdate(new Uint8Array(301))?.kind).toBe("too-large");
    expect(copy.status.limits?.maxUpdateBytes).toBe(300);
  });
});

describe("withLocalCopy: several tabs", () => {
  it("tells the other tabs about too-large, and none sends that update", async () => {
    const name = newDatabaseName();
    const channelA = new FakeChannel(1000);
    const channelB = new FakeChannel(1000);
    channelA.setState("online");
    channelB.setState("online");
    const a = await open(channelA, { databaseName: name, BroadcastChannel: fakeBroadcastChannel });
    const b = await open(channelB, { databaseName: name, BroadcastChannel: fakeBroadcastChannel });

    const [big, later] = editsOf(["v".repeat(1500), "later"]);
    await expect(a.send(big!)).rejects.toMatchObject({ kind: "too-large" });
    await waitFor(() => b.copyStatus.isSendingStopped, "the other tab to hear it");
    await expect(b.send(later!)).rejects.toMatchObject({ kind: "too-large" });
    expect(channelA.sent).toHaveLength(0);
    expect(channelB.sent).toHaveLength(0);
  });

  it("works without a BroadcastChannel", async () => {
    const channel = new FakeChannel(1000);
    channel.setState("online");
    const copy = await open(channel, { BroadcastChannel: null });
    const [big] = editsOf(["u".repeat(1500)]);
    await expect(copy.send(big!)).rejects.toMatchObject({ kind: "too-large" });
    expect(copy.copyStatus.isSendingStopped).toBe(true);
  });

  it("ignores messages from other tabs that are not the two it knows", async () => {
    const name = newDatabaseName();
    const channel = new FakeChannel(1000);
    channel.setState("online");
    const copy = await open(channel, { databaseName: name, BroadcastChannel: fakeBroadcastChannel });
    const stranger = new FakeBroadcastChannel(`molat-offline-copy/${name}/doc`);
    for (const message of [null, 42, "sending-stopped", [], {}, { type: "constructor" }, { type: "__proto__" }, { type: ["discarded"] }, { type: "sending-stopped-x" }]) {
      stranger.postMessage(message);
    }
    await sleep(30);
    expect(copy.copyStatus).toMatchObject({ isSendingStopped: false, isDiscarded: false });
    const [update] = editsOf(["fine"]);
    await copy.send(update!);
    expect(channel.sent).toEqual([update]);
    stranger.close();
  });

  it("discards the local copy only when asked, and every tab learns it", async () => {
    const name = newDatabaseName();
    const channelA = new FakeChannel(1000);
    channelA.setState("online");
    const a = await open(channelA, { databaseName: name, BroadcastChannel: fakeBroadcastChannel });
    const b = await open(new FakeChannel(1000), { databaseName: name, BroadcastChannel: fakeBroadcastChannel });
    const [big] = editsOf(["t".repeat(1500)]);
    await expect(a.send(big!)).rejects.toMatchObject({ kind: "too-large" });
    await sleep(30);
    // Too-large alone never deletes the copy.
    expect((await a.exportLocalCopy()).update.byteLength).toBeGreaterThan(1500);

    await a.discardLocalCopy();
    await waitFor(() => b.copyStatus.isDiscarded, "the other tab to hear it");
    expect(a.copyStatus.isDiscarded).toBe(true);
    await expect(a.send(editsOf(["more"])[0]!)).rejects.toMatchObject({ kind: "unavailable" });
    a.close();
    b.close();
    const reopened = await open(new FakeChannel(1000), { databaseName: name });
    expect(reopened.copyStatus).toMatchObject({ unsentCount: 0, isSendingStopped: false });
    expect(textOf([(await reopened.exportLocalCopy()).update])).toBe("");
  });
});

describe("withLocalCopy: restore recovery", () => {
  it("passes an invalid cursor on, then loads from null and sends the local diff in updates under the limit", async () => {
    const channel = new FakeChannel(1000);
    channel.setState("online");
    const copy = await open(channel);
    const edits = editsOf(["a", "b".repeat(600), "c".repeat(600)]);
    for (const update of edits) await copy.send(update);
    expect(channel.sent).toHaveLength(3);

    // The backend is restored from a backup that only has the first edit, under a new cursor.
    channel.stored = [edits[0]!];
    channel.sent.length = 0;
    channel.validCursor = "c2";
    await expect(copy.loadSince("c1")).rejects.toMatchObject({ kind: "invalid" });

    const recovery = await copy.recoverFromRestore();
    expect(recovery).toMatchObject({ isRestored: true, cursor: "c2" });
    expect(recovery.updates).toEqual([edits[0]]);
    expect(channel.sent.length).toBeGreaterThanOrEqual(2);
    expect(channel.sent.every((update) => update.byteLength <= 1000)).toBe(true);
    expect(textOf(channel.stored)).toBe("a" + "b".repeat(600) + "c".repeat(600));
    expect(copy.copyStatus.isExportAdvised).toBe(false);
  });

  it("keeps the copy and offers export when the diff has an update over the limit", async () => {
    const channel = new FakeChannel(5000);
    channel.setState("online");
    const copy = await open(channel);
    const edits = editsOf(["a", "b".repeat(1500), "c"]);
    for (const update of edits) await copy.send(update);

    // The backend now accepts less, and lost everything but the first edit.
    channel.limits = { maxUpdateBytes: 1000 };
    channel.stored = [edits[0]!];
    channel.sent.length = 0;
    channel.validCursor = "c2";
    const recovery = await copy.recoverFromRestore();
    expect(recovery.isRestored).toBe(false);
    expect(channel.sent).toHaveLength(0);
    expect(copy.copyStatus).toMatchObject({ isExportAdvised: true, isSendingStopped: true });

    const exported = await copy.exportLocalCopy();
    expect(textOf([exported.update])).toBe("a" + "b".repeat(1500) + "c");
  });
});

describe("withLocalCopy: restore recovery in the send queue", () => {
  it("does not resend an update that a send in progress delivers while recovery waits", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    class HeldChannel extends FakeChannel {
      override async send(update: Uint8Array): Promise<void> {
        await gate;
        await super.send(update);
      }
    }
    const channel = new HeldChannel();
    channel.setState("online");
    const copy = await open(channel);
    const [edit] = editsOf(["held"]);

    const sending = copy.send(edit!);
    await waitFor(() => copy.copyStatus.unsentCount === 1, "the edit to be stored");
    const recovering = copy.recoverFromRestore();
    release();
    await sending;
    const recovery = await recovering;

    expect(recovery.isRestored).toBe(true);
    expect(channel.sent).toHaveLength(1);
    expect(copy.copyStatus.unsentCount).toBe(0);
  });
});

describe("withLocalCopy: compacting saved updates", () => {
  it("merges saved updates into fewer records, and keeps the whole document and the unsent update", async () => {
    const name = newDatabaseName();
    const channel = new FakeChannel();
    channel.setState("online");
    const copy = await open(channel, { databaseName: name });
    copy.subscribe(() => undefined);

    const texts = Array.from({ length: 70 }, (_, i) => `l${i};`);
    const edits = editsOf([...texts, "unsent"]);
    for (const update of edits.slice(0, 70)) await copy.send(update);

    const remote = new Y.Doc();
    const remoteUpdates: Uint8Array[] = [];
    remote.on("update", (update: Uint8Array) => remoteUpdates.push(update));
    for (let i = 0; i < 5; i++) remote.getText("u").insert(remote.getText("u").length, `r${i};`);
    channel.emit(remoteUpdates);

    channel.setState("offline");
    await expect(copy.send(edits[70]!)).rejects.toMatchObject({ kind: "offline" });

    const peek = await LocalStore.open("doc", { indexedDB, databaseName: name, encryptionKey: null });
    try {
      await waitFor(async () => (await peek.recordCount()) <= 15, "the saved updates to be merged");
      expect(await peek.recordCount()).toBeLessThan(70);
    } finally {
      peek.close();
    }

    // The backend updates are stored in the background too: wait until the copy holds all of them.
    const exportedDoc = async (): Promise<Y.Doc> => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, (await copy.exportLocalCopy()).update);
      return doc;
    };
    await waitFor(async () => (await exportedDoc()).getText("u").length === "r0;r1;r2;r3;r4;".length, "the backend updates to be stored");
    const exported = await exportedDoc();
    expect(exported.getText("t").toString()).toBe(texts.join("") + "unsent");
    expect(exported.getText("u").toString()).toBe("r0;r1;r2;r3;r4;");

    copy.close();
    const later = new FakeChannel();
    const reopened = await open(later, { databaseName: name });
    expect(reopened.copyStatus.unsentCount).toBe(1);
    later.setState("online");
    await waitFor(() => reopened.copyStatus.unsentCount === 0, "the unsent update to be sent");
    // The sent update builds on the 70 before it; with them it gives the whole text, and it holds only the new edit.
    expect(later.sent).toHaveLength(1);
    expect(textOf([...edits.slice(0, 70), ...later.sent])).toBe(texts.join("") + "unsent");
  });
});

describe("withLocalCopy: input from the backend and other tabs", () => {
  it("keeps readable updates from the backend, skips unreadable ones, and stays quick on large hostile bytes", async () => {
    const name = newDatabaseName();
    const channel = new FakeChannel();
    channel.setState("online");
    const copy = await open(channel, { databaseName: name });
    copy.subscribe(() => undefined);
    const [good] = editsOf(["kept"]);
    const hostile = new Uint8Array(300 * 1024).fill(255);

    channel.emit([hostile]); // warm-up
    // The hostile bytes are timed alone, three times; the readable update is then delivered once.
    expect(timeFastest(() => channel.emit([hostile])).ms).toBeLessThan(timeBudgetMs());
    channel.emit([hostile, good!]);

    await waitFor(async () => textOf([(await copy.exportLocalCopy()).update]) === "kept", "the readable update to be kept");
    copy.close();
    const reopened = await open(new FakeChannel(), { databaseName: name });
    expect(textOf([(await reopened.exportLocalCopy()).update])).toBe("kept");
  });

  it("refuses to open without IndexedDB", async () => {
    await expect(withLocalCopy(new FakeChannel(), { documentId: "doc", indexedDB: null })).rejects.toBeInstanceOf(LocalStoreError);
  });
});

describe("withLocalCopy: closing", () => {
  it("keeps the edits made just before the close", async () => {
    const databaseName = newDatabaseName();
    const updates = editsOf(["one ", "two ", "three"]);
    const copy = await open(new FakeChannel(), { databaseName });
    for (const update of updates) void copy.send(update).catch(() => undefined);
    await copy.close();

    const reopened = await open(new FakeChannel(), { databaseName });
    expect(reopened.copyStatus.unsentCount).toBe(3);
    expect(textOf([(await reopened.exportLocalCopy()).update])).toBe("one two three");
  });
});

describe("withLocalCopy: clearing the copy for sign-out", () => {
  const free = { request: async (_name: string, _options: unknown, run: (lock: unknown) => unknown) => run({}) } as unknown as LockManager;

  it.each(["one document", "every document"])("refuses while %s has unsent edits, also after its key changed, and clears once they are sent", async (which) => {
    const databaseName = newDatabaseName();
    const channel = new FakeChannel();
    const copy = await open(channel, { databaseName });
    const documentId = "doc";
    const scope = which === "one document" ? { documentId } : ("all" as const);
    for (const update of editsOf(["one ", "two"])) void copy.send(update).catch(() => undefined);
    await copy.close();
    await expect(clearLocalCopy(scope, { databaseName })).rejects.toMatchObject({ code: "pending-changes", documentIds: [documentId] });

    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await reencryptLocalData(documentId, { from: null, to: key, databaseName, locks: free });
    await expect(clearLocalCopy(scope, { databaseName })).rejects.toMatchObject({ code: "pending-changes" });

    channel.setState("online");
    const again = await open(channel, { databaseName, encryptionKey: key });
    await vi.waitFor(() => expect(again.copyStatus.unsentCount).toBe(0));
    await again.close();
    await clearLocalCopy(scope, { databaseName });
    const empty = await open(new FakeChannel(), { databaseName });
    expect(textOf([(await empty.exportLocalCopy()).update])).toBe("");
  });
});
