// The UpdateChannel rules from docs/backend/update-channel.md, as checks.
import { isBackendError, type ChannelStatus, type UpdateChannel } from "@molat/backend";
import * as Y from "yjs";
import { canOpen, type Rule, type RuleContext, type UpdateChannelSubject } from "./subject.ts";
import { ConformanceFailure, describe, eventually, expectBackendError, expectThat, holdsExactly, Replica, settles, sleep } from "./support.ts";

type UpdateRule = Rule<UpdateChannelSubject>;

async function replica(subject: UpdateChannelSubject, documentId: string, context: RuleContext, role: "editor" | "reader" = "editor"): Promise<Replica> {
  const channel = await settles(subject.open(documentId, role), "open", context.timeoutMs);
  const client = new Replica(channel);
  await client.connect(context.timeoutMs);
  return client;
}

/** A fresh client's view of everything stored: it loads from scratch. */
async function freshLoad(subject: UpdateChannelSubject, documentId: string, context: RuleContext): Promise<Replica> {
  const channel = await settles(subject.open(documentId, "editor"), "open", context.timeoutMs);
  const client = new Replica(channel);
  await client.catchUp(context.timeoutMs);
  return client;
}

function send(client: Replica, update: Uint8Array, context: RuleContext): Promise<void> {
  return settles(client.channel.send(update), "send", context.timeoutMs);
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
    await settles(subject.restart!(), "restart", context.timeoutMs * 2);
    const reader = await freshLoad(subject, documentId, context);
    expectThat(holdsExactly(reader.doc, writer.made), `after a restart, acknowledged updates are missing ("${reader.text}" instead of "${writer.text}")`);
    // The old channel either sends again (and then stores) or rejects with a BackendError.
    const late = writer.edit(context.random);
    let isStored = false;
    try {
      await send(writer, late, context);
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
    const follower = new Replica(await settles(subject.open(documentId, "editor"), "open", context.timeoutMs));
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
        for (let i = 0; i < 10; i++) {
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

const liveCursors: UpdateRule = {
  id: "live-cursors",
  title: "a cursor passed with a live batch covers only updates the subscriber has",
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    await send(writer, writer.edit(context.random), context); // stored before the subscriber exists
    const subscriber = new Replica(await settles(subject.open(documentId, "editor"), "open", context.timeoutMs));
    subscriber.subscribe();
    await sleep(20);
    for (let i = 0; i < 3; i++) await send(writer, writer.edit(context.random), context);
    await sleep(100);
    const liveCursor = subscriber.live.findLast((batch) => batch.cursor !== undefined)?.cursor;
    if (liveCursor !== undefined) {
      subscriber.cursor = liveCursor;
      await subscriber.catchUp(context.timeoutMs);
      expectThat(
        holdsExactly(subscriber.doc, writer.made),
        "loadSince(a cursor passed with a live batch) didn't return updates stored before the subscription, so that cursor covered updates the subscriber never had",
      );
    }
    subscriber.close();
    writer.close();
  },
};

const compactionKeepsLaterUpdates: UpdateRule = {
  id: "compaction-keeps-later-updates",
  title: "compaction replaces only what its cursor covers: later updates stay, and older cursors still catch up",
  async check(subject, context) {
    const documentId = context.documentId();
    const compactor = await replica(subject, documentId, context);
    if (!compactor.channel.compact) return compactor.close();
    const other = await replica(subject, documentId, context);
    for (let i = 0; i < 2; i++) await send(compactor, compactor.edit(context.random), context);
    const behind = await freshLoad(subject, documentId, context); // its cursor is older than the compaction's
    for (let i = 0; i < 2; i++) await send(compactor, compactor.edit(context.random), context);
    await compactor.catchUp(context.timeoutMs);
    await send(other, other.edit(context.random), context); // stored after the compaction's cursor
    await settles(compactor.channel.compact(Y.encodeStateAsUpdate(compactor.doc), compactor.cursor!), "compact", context.timeoutMs);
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
  title: "a loadSince racing a compaction still leads to the whole document",
  async check(subject, context) {
    const documentId = context.documentId();
    const compactor = await replica(subject, documentId, context);
    if (!compactor.channel.compact) return compactor.close();
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 3; i++) await send(compactor, compactor.edit(context.random), context);
      await compactor.catchUp(context.timeoutMs);
      const racer = new Replica(await settles(subject.open(documentId, "editor"), "open", context.timeoutMs));
      const compaction = settles(compactor.channel.compact(Y.encodeStateAsUpdate(compactor.doc), compactor.cursor!), "compact", context.timeoutMs);
      await sleep(round); // land the load at different points of the compaction
      await racer.catchUp(context.timeoutMs);
      await compaction;
      await send(compactor, compactor.edit(context.random), context);
      await racer.catchUp(context.timeoutMs);
      expectThat(
        holdsExactly(racer.doc, compactor.made),
        `a client that loaded during a compaction ended with "${racer.text}" after catching up, not "${compactor.text}"`,
      );
      racer.close();
    }
    compactor.close();
  },
};

const status: UpdateRule = {
  id: "status",
  title: "a channel comes online, reports status changes, and errors in status are BackendErrors",
  async check(subject, context) {
    const channel = await settles(subject.open(context.documentId(), "editor"), "open", context.timeoutMs);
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

const unauthorized: UpdateRule = {
  id: "unauthorized",
  title: "a client without access gets unauthorized from loadSince and send",
  appliesTo: (subject) => canOpen(subject, "stranger"),
  async check(subject, context) {
    const channel = await settles(subject.open(context.documentId(), "stranger"), "open", context.timeoutMs);
    await expectBackendError(channel.loadSince(null), "unauthorized", "a stranger's loadSince", context.timeoutMs);
    const update = new Replica(channel).edit(context.random);
    await expectBackendError(channel.send(update), "unauthorized", "a stranger's send", context.timeoutMs);
    channel.close();
  },
};

const tooLarge: UpdateRule = {
  id: "too-large",
  title: "an update over the backend's limit is refused with too-large and not stored",
  appliesTo: (subject) => subject.maxUpdateBytes !== undefined,
  async check(subject, context) {
    const documentId = context.documentId();
    const writer = await replica(subject, documentId, context);
    await send(writer, writer.edit(context.random), context);
    const kept = [...writer.made];
    writer.text.insert(0, "x".repeat(subject.maxUpdateBytes! + 1));
    await expectBackendError(writer.channel.send(writer.made.at(-1)!), "too-large", "an update over maxUpdateBytes", context.timeoutMs);
    const fresh = await freshLoad(subject, documentId, context);
    expectThat(holdsExactly(fresh.doc, kept), "an update refused as too large was stored anyway");
    writer.close();
    fresh.close();
  },
};

/** Every UpdateChannel rule, in the order the docs list them. */
export const updateChannelRules: readonly UpdateRule[] = [
  saved,
  survivesRestart,
  duplicatesAndOrder,
  converges,
  cursorNeverSkips,
  liveCursors,
  compactionKeepsLaterUpdates,
  compactionDuringLoad,
  status,
  closed,
  readOnly,
  unauthorized,
  tooLarge,
];
