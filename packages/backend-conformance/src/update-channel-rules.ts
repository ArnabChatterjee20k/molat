// The UpdateChannel rules from docs/backend/update-channel.md, as checks.
import { isBackendError, type ChannelStatus, type UpdateChannel } from "@molat/backend";
import * as Y from "yjs";
import { canOpen, type Rule, type RuleContext, type UpdateChannelSubject } from "./subject.ts";
import { ConformanceFailure, describe, eventually, expectBackendError, expectThat, holdsExactly, Replica, settles, skipRule, sleep, succeeds } from "./support.ts";

type UpdateRule = Rule<UpdateChannelSubject>;

async function replica(subject: UpdateChannelSubject, documentId: string, context: RuleContext, role: "editor" | "reader" = "editor"): Promise<Replica> {
  const channel = await succeeds(subject.open(documentId, role), "open", context.timeoutMs);
  const client = new Replica(channel);
  await client.connect(context.timeoutMs);
  return client;
}

/** A fresh client's view of everything stored: it loads from scratch. */
async function freshLoad(subject: UpdateChannelSubject, documentId: string, context: RuleContext): Promise<Replica> {
  const channel = await succeeds(subject.open(documentId, "editor"), "open", context.timeoutMs);
  const client = new Replica(channel);
  await client.catchUp(context.timeoutMs);
  return client;
}

/** Compacts the way the rules say an editor must: `merged` from one loadSince(null), and the cursor it returned. */
async function compactAll(channel: UpdateChannel, context: RuleContext): Promise<void> {
  const { updates, cursor } = await succeeds(channel.loadSince(null), "loadSince", context.timeoutMs);
  await succeeds(channel.compact!(Y.mergeUpdates([...updates]), cursor), "compact", context.timeoutMs);
}

function send(client: Replica, update: Uint8Array, context: RuleContext): Promise<void> {
  return succeeds(client.channel.send(update), "send", context.timeoutMs);
}

/** Ends a compaction rule for a channel without `compact`: the rule is reported as skipped. */
function noCompact(client: Replica): never {
  client.close();
  skipRule("the channel has no compact, so there is no compaction to check");
}

function waitForStatus(channel: UpdateChannel, check: (status: ChannelStatus) => boolean, what: string, ms: number): Promise<void> {
  return eventually(() => check(channel.status), what, ms);
}

const saved: UpdateRule = {
  id: "saved",
  title: "once send resolves, a fresh client's loadSince(null) returns the update",
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    for (let i = 0; i < 10; i++) {
      await send(writer, writer.edit(context.random), context);
      const reader = await freshLoad(subject, documentId, context);
      expectThat(
        holdsExactly(reader.doc, writer.made),
        `update ${i + 1} was acknowledged, but a loadSince(null) right after it doesn't return it ("${reader.text}" instead of "${writer.text}")`,
      );
      reader.close();
    }
    writer.close();
  },
};

const survivesRestart: UpdateRule = {
  id: "survives-restart",
  title: "acknowledged updates survive a restart of the backend",
  appliesTo: (subject) => subject.restart !== undefined,
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    for (let i = 0; i < 5; i++) await send(writer, writer.edit(context.random), context);
    await succeeds(subject.restart!(), "restart", context.timeoutMs * 2);
    const reader = await freshLoad(subject, documentId, context);
    expectThat(
      holdsExactly(reader.doc, writer.made),
      `after a crash and restart, acknowledged updates are missing ("${reader.text}" instead of "${writer.text}"): send resolved before they were durable`,
    );
    // The old channel either sends again (and then stores) or rejects with a BackendError.
    const late = writer.edit(context.random);
    let isStored = false;
    try {
      await settles(writer.channel.send(late), "send after a restart", context.timeoutMs);
      isStored = true;
    } catch (error) {
      if (error instanceof ConformanceFailure) throw error;
      expectThat(isBackendError(error), `send after a restart rejected with ${describe(error)}, not a BackendError`);
    }
    if (isStored) {
      const after = await freshLoad(subject, documentId, context);
      expectThat(holdsExactly(after.doc, writer.made), "an update acknowledged after the restart is missing");
      after.close();
    }
    reader.close();
    writer.close();
  },
};

const duplicatesAndOrder: UpdateRule = {
  id: "duplicates-and-order",
  title: "duplicate and out-of-order sends are accepted, and the stored document is the same",
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    const [first, second, third] = [writer.edit(context.random), writer.edit(context.random), writer.edit(context.random)];
    for (const update of [third, first, second, first, third]) await send(writer, update, context);
    const reader = await freshLoad(subject, documentId, context);
    expectThat(holdsExactly(reader.doc, writer.made), `after duplicate and reordered sends the stored document is "${reader.text}", not "${writer.text}"`);
    reader.close();
    writer.close();
  },
};

const converges: UpdateRule = {
  id: "converges",
  title: "several clients editing at once, with delays, duplicates and a late send, all end with the same document",
  async check(subject, context) {
    const documentId = context.documentId();
    const clients = await Promise.all([0, 1, 2].map(() => replica(subject, documentId, context)));
    const sends: Promise<void>[] = [];
    await Promise.all(
      clients.map(async (client) => {
        let held: Uint8Array | undefined;
        for (let i = 0; i < 12; i++) {
          await sleep(Math.floor(context.random() * 4));
          const update = client.edit(context.random);
          if (i === 3) {
            held = update; // sent after later updates that depend on it
            continue;
          }
          sends.push(send(client, update, context));
          if (context.random() < 0.2) sends.push(send(client, update, context));
          if (context.random() < 0.2) await client.catchUp(context.timeoutMs);
        }
        if (held) sends.push(send(client, held, context));
      }),
    );
    await Promise.all(sends);
    const everything = clients.flatMap((client) => client.made);
    for (const client of clients) await client.catchUp(context.timeoutMs);
    for (const [index, client] of clients.entries()) {
      expectThat(holdsExactly(client.doc, everything), `client ${index + 1} ended with "${client.text}" after catching up, not the merged document`);
    }
    const fresh = await freshLoad(subject, documentId, context);
    expectThat(holdsExactly(fresh.doc, everything), `a fresh client loaded "${fresh.text}", not the merged document`);
    for (const client of [...clients, fresh]) client.close();
  },
};

const cursorNeverSkips: UpdateRule = {
  id: "cursor-never-skips",
  title: "a client that only follows loadSince cursors, while others send, misses nothing",
  async check(subject, context) {
    const documentId = context.documentId();
    const writers = await Promise.all([0, 1, 2].map(() => replica(subject, documentId, context)));
    const follower = new Replica(await succeeds(subject.open(documentId, "editor"), "open", context.timeoutMs));
    let isWriting = true;
    const following = (async () => {
      while (isWriting) {
        await follower.catchUp(context.timeoutMs);
        await sleep(1);
      }
    })();
    await Promise.all(
      writers.map(async (writer) => {
        const sends: Promise<void>[] = [];
        for (let i = 0; i < 20; i++) {
          sends.push(send(writer, writer.edit(context.random), context));
          await sleep(Math.floor(context.random() * 3));
        }
        await Promise.all(sends);
      }),
    );
    isWriting = false;
    await following;
    await follower.catchUp(context.timeoutMs);
    const everything = writers.flatMap((writer) => writer.made);
    expectThat(
      holdsExactly(follower.doc, everything),
      `following cursors from loadSince lost updates: the follower has "${follower.text}" (a cursor covered an update it never returned)`,
    );
    for (const client of [...writers, follower]) client.close();
  },
};

const noLiveCursor: UpdateRule = {
  id: "no-live-cursor",
  title: "live updates carry no cursor: only loadSince moves it",
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    const subscriber = await replica(subject, documentId, context);
    for (let i = 0; i < 3; i++) await send(writer, writer.edit(context.random), context);
    await eventually(() => holdsExactly(subscriber.doc, writer.made), "the subscriber should receive the live updates", context.timeoutMs);
    expectThat(subscriber.extraLiveArguments === 0, "subscribe passed a cursor with live updates; a live cursor can cover updates the subscriber never had");
    subscriber.close();
    writer.close();
  },
};

/** How many items the updates hold, counted from their per-client clock ranges, so empty diffs and re-encodings count by content. */
function itemsIn(updates: readonly Uint8Array[]): number {
  if (updates.length === 0) return 0;
  const { from, to } = Y.parseUpdateMeta(Y.mergeUpdates([...updates]));
  let items = 0;
  for (const [client, end] of to) items += end - (from.get(client) ?? 0);
  return items;
}

const cursorForward: UpdateRule = {
  id: "cursor-forward",
  title: "a cursor never moves backwards: with nothing new sent, following cursors never returns more content call after call",
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    for (let i = 0; i < 5; i++) await send(writer, writer.edit(context.random), context);
    const follower = new Replica(await succeeds(subject.open(documentId, "editor"), "open", context.timeoutMs));
    // The contract lets loadSince(c) also return updates c covers, so one call may return more than the call before
    // (say, after the backend compacted on its own side). A cursor that moves backwards returns more on every call.
    // Out of reach from outside: a cursor that swings back and forth (all, nothing, all) looks like allowed re-returns.
    let cursor: string | null = null;
    let previous: number | null = null;
    let growth = 0;
    for (let call = 0; call < 6; call++) {
      const loaded: { updates: readonly Uint8Array[]; cursor: string } = await succeeds(follower.channel.loadSince(cursor), "loadSince", context.timeoutMs);
      const items = itemsIn(loaded.updates);
      growth = previous !== null && items > previous ? growth + 1 : 0;
      expectThat(
        growth < 2,
        `with nothing new sent, loadSince calls ${call} and ${call + 1} each returned more content than the call before (now ${items} items): its cursor moved backwards`,
      );
      previous = items;
      cursor = loaded.cursor;
    }
    writer.close();
    follower.close();
  },
};

const cursorsChecked: UpdateRule = {
  id: "cursors-checked",
  title: "loadSince refuses with invalid a cursor it didn't issue for this document's current incarnation",
  async check(subject, context) {
    const first = context.documentId();
    const second = context.documentId();
    const writer = await replica(subject, first, context);
    const other = await replica(subject, second, context);
    for (let i = 0; i < 3; i++) await send(writer, writer.edit(context.random), context);
    await send(other, other.edit(context.random), context);
    await writer.catchUp(context.timeoutMs);
    await expectBackendError(other.channel.loadSince(writer.cursor), "invalid", "loadSince with a cursor from another document", context.timeoutMs);
    // Once the other document has had as many updates, a backend that checks only a cursor's position would take it.
    for (let i = 0; i < 3; i++) await send(other, other.edit(context.random), context);
    await expectBackendError(
      other.channel.loadSince(writer.cursor),
      "invalid",
      "loadSince with a cursor from another document, whose position this document has reached",
      context.timeoutMs,
    );
    await expectBackendError(other.channel.loadSince("not a cursor"), "invalid", "loadSince with a malformed cursor", context.timeoutMs);
    if (subject.cursorBeyond) {
      const beyond = subject.cursorBeyond(writer.cursor!);
      await expectBackendError(writer.channel.loadSince(beyond), "invalid", "loadSince with a cursor beyond the backend's current position", context.timeoutMs);
    }
    if (subject.backup) {
      const backup = await succeeds(subject.backup(first), "backup", context.timeoutMs);
      await send(writer, writer.edit(context.random), context);
      await writer.catchUp(context.timeoutMs);
      const old = writer.cursor;
      await succeeds(backup.restore(), "restore", context.timeoutMs);
      const reader = await freshLoad(subject, first, context);
      await expectBackendError(reader.channel.loadSince(old), "invalid", "loadSince with a cursor from before a restore", context.timeoutMs);
      // The same once the restored document has had more updates than the old cursor counted.
      for (let i = 0; i < 2; i++) await send(reader, reader.edit(context.random), context);
      await expectBackendError(
        reader.channel.loadSince(old),
        "invalid",
        "loadSince with a cursor from before a restore, once the restored document has reached its position again",
        context.timeoutMs,
      );
      reader.close();
    }
    writer.close();
    other.close();
  },
};

const restoreRecovery: UpdateRule = {
  id: "restore-recovery",
  title: "after a restore, an editor's next loadSince is refused, and its re-sent state brings back what the restore lost",
  appliesTo: (subject) => subject.backup !== undefined,
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    await send(writer, writer.edit(context.random), context);
    const backup = await succeeds(subject.backup!(documentId), "backup", context.timeoutMs);
    for (let i = 0; i < 2; i++) await send(writer, writer.edit(context.random), context); // lost by the restore
    await writer.catchUp(context.timeoutMs);
    await succeeds(backup.restore(), "restore", context.timeoutMs);
    await writer.catchUp(context.timeoutMs);
    expectThat(writer.recoveries === 1, "after a restore, loadSince with a cursor from before it wasn't refused as invalid, so the editor never re-sent what the restore lost");
    await send(writer, writer.edit(context.random), context);
    const fresh = await freshLoad(subject, documentId, context);
    expectThat(holdsExactly(fresh.doc, writer.made), `after a restore and the editor's re-send, a fresh client has "${fresh.text}", not "${writer.text}"`);
    writer.close();
    fresh.close();
  },
};

const compactionKeepsLaterUpdates: UpdateRule = {
  id: "compaction-keeps-later-updates",
  title: "compaction replaces only what its cursor covers: later updates stay, and older cursors still catch up",
  async check(subject, context) {
    const documentId = context.documentId();
    const compactor = await replica(subject, documentId, context);
    if (!compactor.channel.compact) noCompact(compactor);
    const other = await replica(subject, documentId, context);
    for (let i = 0; i < 2; i++) await send(compactor, compactor.edit(context.random), context);
    const behind = await freshLoad(subject, documentId, context); // its cursor is older than the compaction's
    for (let i = 0; i < 2; i++) await send(compactor, compactor.edit(context.random), context);
    const { updates, cursor } = await succeeds(compactor.channel.loadSince(null), "loadSince", context.timeoutMs);
    await send(other, other.edit(context.random), context); // stored after the compaction's cursor
    await succeeds(compactor.channel.compact!(Y.mergeUpdates([...updates]), cursor), "compact", context.timeoutMs);
    const everything = [...compactor.made, ...other.made];
    const fresh = await freshLoad(subject, documentId, context);
    expectThat(holdsExactly(fresh.doc, everything), `after compaction a fresh client has "${fresh.text}": an update stored after the compaction's cursor was lost`);
    await behind.catchUp(context.timeoutMs);
    expectThat(holdsExactly(behind.doc, everything), `a client holding a cursor from before the compaction caught up to "${behind.text}", not the whole document`);
    for (const client of [compactor, other, behind, fresh]) client.close();
  },
};

const compactionDuringLoad: UpdateRule = {
  id: "compaction-during-load",
  title: "a loadSince or sends racing a compaction: the loader still reaches the whole document, and every acknowledged send survives",
  async check(subject, context) {
    const documentId = context.documentId();
    const compactor = await replica(subject, documentId, context);
    if (!compactor.channel.compact) noCompact(compactor);
    const sender = await replica(subject, documentId, context);
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 3; i++) await send(compactor, compactor.edit(context.random), context);
      const racer = new Replica(await succeeds(subject.open(documentId, "editor"), "open", context.timeoutMs));
      const compaction = compactAll(compactor.channel, context);
      // Sends land at different points of the compaction, without waiting for each other's acknowledgement.
      const sends: Promise<void>[] = [];
      const loading = sleep(round).then(() => racer.catchUp(context.timeoutMs)); // the load lands at different points too
      for (let i = 0; i < 5; i++) {
        sends.push(send(sender, sender.edit(context.random), context));
        await sleep(1 + ((round + i) % 3));
      }
      await loading;
      await Promise.all([compaction, ...sends]);
      await send(compactor, compactor.edit(context.random), context);
      await racer.catchUp(context.timeoutMs);
      const everything = [...compactor.made, ...sender.made];
      const fresh = await freshLoad(subject, documentId, context);
      expectThat(
        holdsExactly(fresh.doc, everything),
        `updates acknowledged while a compaction ran were lost: a fresh client has "${fresh.text}" (round ${round + 1})`,
      );
      expectThat(
        holdsExactly(racer.doc, everything),
        `a client that loaded during a compaction ended with "${racer.text}" after catching up, not the whole document`,
      );
      racer.close();
      fresh.close();
    }
    compactor.close();
    sender.close();
  },
};

const status: UpdateRule = {
  id: "status",
  title: "a channel comes online, reports status changes, and errors in status are BackendErrors",
  async check(subject, context) {
    const channel = await succeeds(subject.open(context.documentId(), "editor"), "open", context.timeoutMs);
    const seen: ChannelStatus[] = [];
    const stop = channel.onStatus((next) => seen.push(next));
    await waitForStatus(channel, (s) => s.state === "online", "the channel should come online", context.timeoutMs);
    expectThat(channel.status.isReadOnly !== true, "an editor's channel reports isReadOnly");
    for (const next of [channel.status, ...seen]) {
      if (next.error !== undefined) expectThat(isBackendError(next.error), `status.error is ${describe(next.error)}, not a BackendError`);
    }
    stop();
    stop();
    channel.close();
    await waitForStatus(channel, (s) => s.state === "closed", "a closed channel's status should be closed", context.timeoutMs);
  },
};

const closed: UpdateRule = {
  id: "closed",
  title: "after close, send and loadSince reject with offline",
  async check(subject, context) {
    const client = await replica(subject, context.documentId(), context);
    const update = client.edit(context.random);
    client.close();
    await expectBackendError(client.channel.send(update), "offline", "send after close", context.timeoutMs);
    await expectBackendError(client.channel.loadSince(null), "offline", "loadSince after close", context.timeoutMs);
  },
};

const readOnly: UpdateRule = {
  id: "read-only",
  title: "a reader's channel says isReadOnly, can load, and its sends are refused with forbidden and not stored",
  appliesTo: (subject) => canOpen(subject, "reader"),
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    await send(writer, writer.edit(context.random), context);
    const reader = await replica(subject, documentId, context, "reader");
    await waitForStatus(reader.channel, (s) => s.state === "online" && s.isReadOnly === true, "a reader's channel should report isReadOnly while online", context.timeoutMs);
    expectThat(holdsExactly(reader.doc, writer.made), "a reader couldn't load the document");
    await expectBackendError(reader.channel.send(reader.edit(context.random)), "forbidden", "a reader's send", context.timeoutMs);
    const fresh = await freshLoad(subject, documentId, context);
    expectThat(holdsExactly(fresh.doc, writer.made), "a reader's refused update was stored anyway");
    for (const client of [writer, reader, fresh]) client.close();
  },
};

const noAccess: UpdateRule = {
  id: "no-access",
  title: "a signed-in client without access gets forbidden (or not-found) from loadSince and send, and its send isn't stored",
  appliesTo: (subject) => canOpen(subject, "outsider"),
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    await send(writer, writer.edit(context.random), context);
    const channel = await succeeds(subject.open(documentId, "outsider"), "open", context.timeoutMs);
    const refused = ["forbidden", "not-found"] as const;
    await expectBackendError(channel.loadSince(null), refused, "loadSince by a signed-in client without access", context.timeoutMs);
    const update = new Replica(channel).edit(context.random);
    await expectBackendError(channel.send(update), refused, "send by a signed-in client without access", context.timeoutMs);
    channel.close();
    const fresh = await freshLoad(subject, documentId, context);
    expectThat(holdsExactly(fresh.doc, writer.made), "an update from a client without access was stored anyway");
    writer.close();
    fresh.close();
  },
};

const signedOut: UpdateRule = {
  id: "signed-out",
  title: "a client with no or invalid credentials gets unauthorized from loadSince and send, and its send isn't stored",
  appliesTo: (subject) => canOpen(subject, "signed-out"),
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    await send(writer, writer.edit(context.random), context);
    const channel = await succeeds(subject.open(documentId, "signed-out"), "open", context.timeoutMs);
    await expectBackendError(channel.loadSince(null), "unauthorized", "loadSince with no or invalid credentials", context.timeoutMs);
    const update = new Replica(channel).edit(context.random);
    await expectBackendError(channel.send(update), "unauthorized", "send with no or invalid credentials", context.timeoutMs);
    channel.close();
    const fresh = await freshLoad(subject, documentId, context);
    expectThat(holdsExactly(fresh.doc, writer.made), "an update sent with no or invalid credentials was stored anyway");
    writer.close();
    fresh.close();
  },
};

const statedLimit: UpdateRule = {
  id: "stated-limit",
  title: "a backend with an update limit states it, takes updates under it, and refuses one over it with too-large",
  appliesTo: (subject) => subject.maxUpdateBytes !== undefined,
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    await waitForStatus(writer.channel, (s) => s.state === "online", "the channel should come online", context.timeoutMs);
    const stated = writer.channel.status.limits?.maxUpdateBytes ?? writer.channel.limits?.maxUpdateBytes;
    expectThat(stated !== undefined, "the backend refuses large updates but states no limits.maxUpdateBytes, so the editor can't refuse an edit before it enters the document");
    expectThat(stated <= subject.maxUpdateBytes!, `the stated limit (${stated}) is above the one the backend enforces (${subject.maxUpdateBytes})`);
    for (let i = 0; i < 3; i++) {
      writer.text.insert(0, "z".repeat(Math.floor(stated / 2)));
      await send(writer, writer.made.at(-1)!, context); // the limit is per send: a document may grow past it
    }
    writer.text.insert(0, "x".repeat(Math.max(0, stated - 64)));
    const under = writer.made.at(-1)!;
    expectThat(under.byteLength <= stated, "the kit's under-limit update came out too big");
    await send(writer, under, context);
    const kept = [...writer.made];
    writer.text.insert(0, "y".repeat(stated + 1));
    await expectBackendError(writer.channel.send(writer.made.at(-1)!), "too-large", "an update over the stated limit", context.timeoutMs);
    const fresh = await freshLoad(subject, documentId, context);
    expectThat(holdsExactly(fresh.doc, kept), "an update refused as too large was stored anyway");
    writer.close();
    fresh.close();
  },
};

const tooBigIsTooLarge: UpdateRule = {
  id: "too-big-is-too-large",
  title: "an update too big for the backend is refused as too-large, and the channel never reports it as offline",
  appliesTo: (subject) => subject.maxUpdateBytes !== undefined,
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    await waitForStatus(writer.channel, (s) => s.state === "online", "the channel should come online", context.timeoutMs);
    const seen: ChannelStatus[] = [];
    const stop = writer.channel.onStatus((status) => seen.push(status));
    writer.text.insert(0, "y".repeat(subject.maxUpdateBytes! + 1));
    const refusal = writer.channel.send(writer.made.at(-1)!).then(
      () => undefined,
      (error: unknown) => error,
    );
    const error = await settles(refusal, "send of an update over the limit", context.timeoutMs);
    expectThat(
      isBackendError(error) && error.kind === "too-large",
      `an update over the limit was refused with ${isBackendError(error) ? error.kind : String(error)}, not too-large; an editor told offline reconnects and sends it again, forever`,
    );
    // A transport may have to reconnect after "message too big", but it must say why: too-large, never offline.
    await sleep(context.settleMs);
    stop();
    const offline = seen.filter((status) => status.error?.kind === "offline" || (status.state === "offline" && status.error?.kind !== "too-large"));
    expectThat(
      offline.length === 0,
      `after an update over the limit, the channel reported ${offline.map((status) => `${status.state}/${status.error?.kind ?? "no error"}`).join(", ")}; it must report too-large, never offline`,
    );
    writer.close();
  },
};

const compactionChecked: UpdateRule = {
  id: "compaction-checked",
  title: "compact needs edit access and a cursor issued for this document, and changes nothing when refused",
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    if (!writer.channel.compact) noCompact(writer);
    for (let i = 0; i < 3; i++) await send(writer, writer.edit(context.random), context);
    await writer.catchUp(context.timeoutMs);
    const empty = new Uint8Array([0, 0]);
    if (canOpen(subject, "reader")) {
      const reader = await replica(subject, documentId, context, "reader");
      await expectBackendError(reader.channel.compact!(empty, reader.cursor!), "forbidden", "a reader's compact", context.timeoutMs);
      reader.close();
    }
    const elsewhere = await replica(subject, context.documentId(), context);
    await send(elsewhere, elsewhere.edit(context.random), context);
    await elsewhere.catchUp(context.timeoutMs);
    await expectBackendError(writer.channel.compact!(empty, elsewhere.cursor!), "invalid", "compact with a cursor from another document", context.timeoutMs);
    await expectBackendError(writer.channel.compact!(empty, "not a cursor"), "invalid", "compact with a malformed cursor", context.timeoutMs);
    if (subject.cursorBeyond) {
      const beyond = subject.cursorBeyond(writer.cursor!);
      await expectBackendError(writer.channel.compact!(empty, beyond), "invalid", "compact with an upTo beyond the backend's current position", context.timeoutMs);
    }
    if (subject.backup) {
      const old = writer.cursor!;
      const backup = await succeeds(subject.backup(documentId), "backup", context.timeoutMs);
      await succeeds(backup.restore(), "restore", context.timeoutMs);
      await expectBackendError(writer.channel.compact!(empty, old), "invalid", "compact with an upTo from before a restore", context.timeoutMs);
    }
    const fresh = await freshLoad(subject, documentId, context);
    expectThat(holdsExactly(fresh.doc, writer.made), `a refused compaction changed the document (now "${fresh.text}")`);
    for (const client of [writer, elsewhere, fresh]) client.close();
  },
};

/** Every UpdateChannel rule, in the order the docs list them. */
export const updateChannelRules: readonly UpdateRule[] = [
  saved,
  survivesRestart,
  duplicatesAndOrder,
  converges,
  cursorNeverSkips,
  noLiveCursor,
  cursorForward,
  cursorsChecked,
  restoreRecovery,
  compactionKeepsLaterUpdates,
  compactionDuringLoad,
  compactionChecked,
  status,
  closed,
  readOnly,
  noAccess,
  signedOut,
  statedLimit,
  tooBigIsTooLarge,
];
