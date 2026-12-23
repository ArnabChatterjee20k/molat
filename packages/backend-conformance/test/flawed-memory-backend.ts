// Broken copies of the memory backend, one for each way to break a rule, to prove the kit catches each of them.
// The backend itself (`@molat/backend/memory`) has no flaws to switch on: each one here is put around it, by changing the
// options it is made with or by replacing calls of the contracts it returns.
import { BackendError, commentLimits, isSuggestionKind, maxPresenceStateBytes, presenceTiming, suggestionDetailsLimits } from "@molat/backend";
import type {
  AssetStore,
  ChannelStatus,
  Comment,
  CommentStore,
  DocumentStore,
  PresenceChannel,
  PresencePeer,
  PresenceState,
  SuggestionDetailsInput,
  SuggestionDetailsStore,
  UpdateChannel,
  UpdatesSince,
} from "@molat/backend";
import { createMemoryBackend, systemClock, type Access, type MemoryBackend, type MemoryBackendOptions } from "@molat/backend/memory";
import type { Actor, Doc } from "@molat/engine";
import { seededRandom, sleep } from "../src/support.ts";

/** What a flaw replaces. Each function gets the sound contract and returns the calls that take the place of its own. */
interface Replacements {
  updates?(channel: UpdateChannel, documentId: string, actor: Actor): Partial<UpdateChannel>;
  presence?(channel: PresenceChannel, documentId: string, actor: Actor): Partial<PresenceChannel>;
  documents?(store: DocumentStore, actor: Actor): Partial<DocumentStore>;
  comments?(store: CommentStore, actor: Actor): Partial<CommentStore>;
  suggestionDetails?(store: SuggestionDetailsStore, actor: Actor): Partial<SuggestionDetailsStore>;
  assets?(store: AssetStore): Partial<AssetStore>;
  /** Runs just before a restart. */
  beforeRestart?(): void;
}

/** The sound backend a flaw is put around. */
interface Sound {
  readonly memory: MemoryBackend;
  readonly maxUpdateBytes: number;
  accessFor(actor: Actor, documentId: string): Access;
  /** The backend's own way in, which may read and edit every document: for a flaw that skips an access check. */
  readonly inside: { readonly documents: DocumentStore; updates(documentId: string): UpdateChannel; presence(documentId: string): PresenceChannel };
}

interface FlawedBackend {
  /** Changes to the options the sound backend is made with. */
  options?(options: MemoryBackendOptions): MemoryBackendOptions;
  /** Called once per backend, so what a flaw keeps between calls lives in its closure. */
  replace?(sound: Sound): Replacements;
}

/** `target` with some of its members replaced. Everything else is still `target`'s own. */
function withReplaced<T extends object>(target: T, replaced: Partial<T> | undefined): T {
  if (!replaced) return target;
  return new Proxy(target, {
    get(_, key) {
      if (Object.hasOwn(replaced, key)) return Reflect.get(replaced, key) as unknown;
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}

/** A map that makes the entry it is asked for. */
function madeOnDemand<T>(make: () => T): (key: string) => T {
  const made = new Map<string, T>();
  return (key) => {
    let value = made.get(key);
    if (value === undefined) made.set(key, (value = make()));
    return value;
  };
}

// ---- Updates ----

const updatesFlaw = (replace: (sound: Sound) => NonNullable<Replacements["updates"]>): FlawedBackend => ({ replace: (sound) => ({ updates: replace(sound) }) });

const keyOf = (update: Uint8Array) => update.join(",");

/** The parts of the memory backend's cursor, `<incarnation>:<seq>`. */
function partsOf(cursor: string): { incarnation: string; seq: number } | undefined {
  const match = /^([a-z0-9]+):(\d+)$/.exec(cursor);
  return match ? { incarnation: match[1]!, seq: Number(match[2]) } : undefined;
}

/** `loadSince` and `compact` for a backend that takes `cursor` as `accepted` says. `accepted` returns the position to use, or undefined to leave the cursor as it is. */
function acceptingCursors(channel: UpdateChannel, accepted: (cursor: string, current: { incarnation: string; seq: number }) => number | undefined): Pick<UpdateChannel, "loadSince" | "compact"> {
  const translate = async (cursor: string) => {
    const current = partsOf((await channel.loadSince(null)).cursor)!;
    const seq = accepted(cursor, current);
    return seq === undefined ? cursor : `${current.incarnation}:${seq}`;
  };
  return {
    loadSince: async (cursor) => channel.loadSince(cursor === null ? null : await translate(cursor)),
    compact: async (merged, upTo) => channel.compact!(merged, await translate(upTo)),
  };
}

/** `loadSince` for a backend that lost, or doesn't show, the updates `isHidden` picks. Its cursor covers them all the same. */
const hiding = (channel: UpdateChannel, isHidden: (key: string) => boolean) => async (cursor: string | null): Promise<UpdatesSince> => {
  const loaded = await channel.loadSince(cursor);
  return { ...loaded, updates: loaded.updates.filter((update) => !isHidden(keyOf(update))) };
};

/** A channel's status with changes of its own mixed in: `report` announces one that the sound channel never had. */
function reportingStatus(channel: UpdateChannel) {
  const listeners = new Set<(status: ChannelStatus) => void>();
  let own: ChannelStatus | undefined;
  channel.onStatus((status) => {
    own = undefined;
    for (const listener of listeners) listener(status);
  });
  return {
    report(status: ChannelStatus): void {
      own = status;
      for (const listener of listeners) listener(status);
    },
    replaced: {
      get status() {
        return own ?? channel.status;
      },
      onStatus(listener: (status: ChannelStatus) => void) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
  };
}

/** Every status the channel reports, changed by `change`; undefined means it is never reported. */
const changingStatus = (change: (status: ChannelStatus) => ChannelStatus | undefined) =>
  updatesFlaw(() => (channel) => ({
    get status() {
      return change(channel.status) ?? { state: "connecting" as const };
    },
    onStatus: (listener) =>
      channel.onStatus((status) => {
        const changed = change(status);
        if (changed) listener(changed);
      }),
  }));

/** Calls after `close` end as `ended` says. */
const afterClose = (ended: () => Promise<never>) =>
  updatesFlaw(() => (channel) => {
    const isClosed = () => channel.status.state === "closed";
    return {
      send: (update) => (isClosed() ? ended() : channel.send(update)),
      loadSince: (cursor) => (isClosed() ? ended() : channel.loadSince(cursor)),
      compact: (merged, upTo) => (isClosed() ? ended() : channel.compact!(merged, upTo)),
    };
  });

const connectionClosed = () => new BackendError("offline", "connection closed");

const updateFlaws = {
  "ack-before-store": updatesFlaw(() => (channel) => ({
    send: async (update) => {
      const sent = update.slice();
      setTimeout(() => void channel.send(sent).catch(() => {}), 20);
    },
  })),
  // What was sent in the last 50 ms before a restart was acknowledged, but not written.
  "lost-on-restart": {
    replace() {
      const unwritten = new Set<string>();
      const lost = new Set<string>();
      return {
        updates: (channel) => ({
          async send(update) {
            await channel.send(update);
            const key = keyOf(update);
            unwritten.add(key);
            setTimeout(() => unwritten.delete(key), 50);
          },
          loadSince: hiding(channel, (key) => lost.has(key)),
        }),
        beforeRestart() {
          for (const key of unwritten) lost.add(key);
          unwritten.clear();
        },
      };
    },
  },
  "duplicate-refused": updatesFlaw(() => {
    const seenIn = madeOnDemand(() => new Set<string>());
    return (channel, documentId) => ({
      async send(update) {
        const key = keyOf(update);
        if (seenIn(documentId).has(key)) throw new BackendError("invalid", "duplicate update");
        await channel.send(update);
        seenIn(documentId).add(key);
      },
    });
  }),
  // Every second send takes its number at once and is committed later, so numbers commit out of order.
  "cursor-skips": updatesFlaw(() => {
    const uncommitted = new Set<string>();
    let sends = 0;
    return (channel) => ({
      async send(update) {
        if (++sends % 2 === 0) return channel.send(update);
        const key = keyOf(update);
        uncommitted.add(key);
        try {
          await channel.send(update);
          await sleep(10);
        } finally {
          uncommitted.delete(key);
        }
      },
      loadSince: hiding(channel, (key) => uncommitted.has(key)),
    });
  }),
  // Like "cursor-skips", but only every 7th send, which is committed once a cursor has moved past it.
  "cursor-skips-rarely": updatesFlaw(() => {
    const documentOf = madeOnDemand(() => ({ sends: 0, uncommitted: new Map<string, { isPassed: boolean }>() }));
    return (channel, documentId) => {
      const document = documentOf(documentId);
      const load = hiding(channel, (key) => document.uncommitted.has(key));
      return {
        async send(update) {
          if (++document.sends % 7 !== 0) return channel.send(update);
          const key = keyOf(update);
          const entry = { isPassed: false };
          document.uncommitted.set(key, entry);
          try {
            await channel.send(update);
            for (let waited = 0; !entry.isPassed && waited < 200; waited++) await sleep(1);
          } finally {
            document.uncommitted.delete(key);
          }
        },
        async loadSince(cursor) {
          const pending = [...document.uncommitted.values()];
          const loaded = await load(cursor);
          for (const entry of pending) entry.isPassed = true;
          return loaded;
        },
      };
    };
  }),
  "cursor-in-subscribe": updatesFlaw(() => (channel) => ({
    subscribe: (listener) =>
      channel.subscribe((updates) => {
        const withCursor = listener as (updates: readonly Uint8Array[], cursor: string) => void;
        void channel.loadSince(null).then(({ cursor }) => withCursor(updates, cursor)).catch(() => {});
      }),
  })),
  // The cursor is only the position, so one from anywhere passes.
  "cursor-without-incarnation": updatesFlaw(() => (channel) => {
    const accepting = acceptingCursors(channel, (cursor, current) => (/^\d{1,15}$/.test(cursor) ? Math.min(Number(cursor), current.seq) : undefined));
    return {
      ...accepting,
      async loadSince(cursor) {
        const loaded = await accepting.loadSince(cursor);
        return { ...loaded, cursor: String(partsOf(loaded.cursor)!.seq) };
      },
    };
  }),
  // Only the position is checked, so a cursor from another document or incarnation passes when it is low enough.
  "incarnation-ignored": updatesFlaw(() => (channel) => acceptingCursors(channel, (cursor) => partsOf(cursor)?.seq)),
  // The same, but only for a cursor this document gave out before it was restored.
  "restored-cursor-accepted": updatesFlaw(() => {
    const incarnationsOf = madeOnDemand(() => new Set<string>());
    return (channel, documentId) => {
      const accepting = acceptingCursors(channel, (cursor) => {
        const parts = partsOf(cursor);
        return parts && incarnationsOf(documentId).has(parts.incarnation) ? parts.seq : undefined;
      });
      return {
        ...accepting,
        async loadSince(cursor) {
          const loaded = await accepting.loadSince(cursor);
          incarnationsOf(documentId).add(partsOf(loaded.cursor)!.incarnation);
          return loaded;
        },
      };
    };
  }),
  "beyond-accepted": updatesFlaw(() => (channel) =>
    acceptingCursors(channel, (cursor, current) => {
      const parts = partsOf(cursor);
      return parts?.incarnation === current.incarnation ? Math.min(parts.seq, current.seq) : undefined;
    }),
  ),
  "cursor-backwards": updatesFlaw(() => (channel) => ({
    async loadSince(cursor) {
      const loaded = await channel.loadSince(cursor);
      const { incarnation, seq } = partsOf(loaded.cursor)!;
      const after = cursor === null ? 0 : partsOf(cursor)!.seq;
      return { ...loaded, cursor: `${incarnation}:${Math.max(0, (after > 0 ? after : seq) - 1)}` };
    },
  })),
  // Reads the document, waits, and writes it back with the new update: a send that lands in between is lost.
  "send-not-atomic": updatesFlaw(() => {
    const documentOf = madeOnDemand(() => ({ stored: [] as readonly string[], lost: new Set<string>() }));
    return (channel, documentId) => {
      const document = documentOf(documentId);
      return {
        async send(update) {
          await channel.send(update);
          const key = keyOf(update);
          const read = document.stored;
          await sleep(0);
          const written = [...read, key];
          for (const other of document.stored) if (!written.includes(other)) document.lost.add(other);
          document.stored = written;
        },
        loadSince: hiding(channel, (key) => document.lost.has(key)),
      };
    };
  }),
  // Reads the document, waits, and writes back what it read: a send that lands in between is lost.
  "compaction-overwrites-concurrent": updatesFlaw(() => {
    const documentOf = madeOnDemand(() => ({ compactions: 0, lost: new Set<string>() }));
    return (channel, documentId) => {
      const document = documentOf(documentId);
      return {
        async send(update) {
          await channel.send(update);
          if (document.compactions > 0) document.lost.add(keyOf(update));
        },
        async compact(merged, upTo) {
          await channel.compact!(merged, upTo);
          document.compactions++;
          await sleep(5);
          document.compactions--;
        },
        loadSince: hiding(channel, (key) => document.lost.has(key)),
      };
    };
  }),
  "compaction-drops-later": updatesFlaw(() => {
    const lost = new Set<string>();
    return (channel) => ({
      async compact(merged, upTo) {
        const later = (await channel.loadSince(upTo)).updates;
        await channel.compact!(merged, upTo);
        for (const update of later) lost.add(keyOf(update));
      },
      loadSince: hiding(channel, (key) => lost.has(key)),
    });
  }),
  // Removes the updates it replaces, and adds the merged one a moment later.
  "compaction-not-atomic": updatesFlaw(() => {
    const notYetAdded = new Set<string>();
    return (channel) => ({
      async compact(merged, upTo) {
        const key = keyOf(merged);
        notYetAdded.add(key);
        try {
          await channel.compact!(merged, upTo);
          await sleep(5);
        } finally {
          notYetAdded.delete(key);
        }
      },
      loadSince: hiding(channel, (key) => notYetAdded.has(key)),
    });
  }),
  // Neither who compacts nor the cursor is checked.
  "compact-unchecked": updatesFlaw(({ inside }) => (_channel, documentId) => ({
    async compact(merged, upTo) {
      const channel = inside.updates(documentId);
      try {
        await acceptingCursors(channel, (cursor, current) => Math.min(partsOf(cursor)?.seq ?? current.seq, current.seq)).compact!(merged, upTo);
      } finally {
        channel.close();
      }
    },
  })),
  // The rules of a restore: every older cursor must be refused. Here every incarnation goes by the document's first name.
  "restore-keeps-incarnation": updatesFlaw(() => {
    const firstOf = madeOnDemand(() => ({ incarnation: undefined as string | undefined }));
    return (channel, documentId) => {
      const first = firstOf(documentId);
      const accepting = acceptingCursors(channel, (cursor, current) => {
        const parts = partsOf(cursor);
        return parts && parts.incarnation === first.incarnation ? Math.min(parts.seq, current.seq) : undefined;
      });
      return {
        ...accepting,
        async loadSince(cursor) {
          const loaded = await accepting.loadSince(cursor);
          const { incarnation, seq } = partsOf(loaded.cursor)!;
          first.incarnation ??= incarnation;
          return { ...loaded, cursor: `${first.incarnation}:${seq}` };
        },
      };
    };
  }),
  "never-online": changingStatus((status) => (status.state === "closed" ? status : undefined)),
  "read-only-hidden": changingStatus(({ isReadOnly: _, ...status }) => status),
  "close-hangs": afterClose(() => new Promise<never>(() => {})),
  "plain-errors": afterClose(() => Promise.reject(new Error("channel closed"))),
  "limit-unstated": updatesFlaw(() => () => ({ limits: undefined }) as Partial<UpdateChannel>),
  "oversize-accepted": {
    options: (options) => ({ ...options, maxUpdateBytes: Infinity }),
    replace: ({ maxUpdateBytes }) => ({ updates: () => ({ limits: { maxUpdateBytes } }) }),
  },
  "limit-counts-total": updatesFlaw(({ maxUpdateBytes }) => {
    const documentOf = madeOnDemand(() => ({ bytes: 0 }));
    return (channel, documentId) => ({
      async send(update) {
        const document = documentOf(documentId);
        if (update.byteLength <= maxUpdateBytes && document.bytes + update.byteLength > maxUpdateBytes) throw new BackendError("too-large", "document over the size limit");
        await channel.send(update);
        document.bytes += update.byteLength;
      },
    });
  }),
  // As if a WebSocket close 1009 ("message too big") were reported as a dropped connection.
  "too-big-as-offline": updatesFlaw(({ maxUpdateBytes }) => (channel) => {
    const { report, replaced } = reportingStatus(channel);
    return withStatus(replaced, {
      async send(update) {
        if (update.byteLength <= maxUpdateBytes) return channel.send(update);
        const dropped = connectionClosed();
        report({ state: "offline", error: dropped });
        queueMicrotask(() => report({ state: "online" }));
        throw dropped;
      },
    });
  }),
  // Refuses the update rightly, and drops the connection a moment later.
  "offline-after-too-large": updatesFlaw(({ maxUpdateBytes }) => (channel) => {
    const { report, replaced } = reportingStatus(channel);
    return withStatus(replaced, {
      async send(update) {
        if (update.byteLength > maxUpdateBytes) {
          setTimeout(() => {
            report({ state: "offline", error: connectionClosed() });
            queueMicrotask(() => report({ state: "online" }));
          }, 50);
        }
        return channel.send(update);
      },
    });
  }),
} satisfies Record<string, FlawedBackend>;

/** `replaced`, whose `status` is a getter, with more members. (A spread would read the getter once.) */
function withStatus(replaced: Partial<UpdateChannel>, more: Partial<UpdateChannel>): Partial<UpdateChannel> {
  return Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(replaced), ...Object.getOwnPropertyDescriptors(more) }) as Partial<UpdateChannel>;
}

// ---- Presence ----

const presenceFlaw = (replace: (sound: Sound) => NonNullable<Replacements["presence"]>): FlawedBackend => ({ replace: (sound) => ({ presence: replace(sound) }) });

/** Every peer a client hears of, changed by `change`. */
const changingPeers = (change: (peer: PresencePeer) => PresencePeer) =>
  presenceFlaw(() => (channel) => ({ subscribe: (listener) => channel.subscribe((peers) => listener(peers.map(change))) }));

const sizeOf = (state: PresenceState | null) => (state === null ? 0 : new TextEncoder().encode(JSON.stringify(state)).byteLength);

/** States over the cap that `isRelayed` lets through reach the other clients. */
const relayingOversize = (isRelayed: (state: PresenceState) => boolean) =>
  presenceFlaw(() => {
    // The sound backend refuses such a state, so it is sent under a small one that names it.
    const oversize = new Map<string, PresenceState>();
    return (channel) => ({
      async publish(state) {
        if (state === null || sizeOf(state) <= maxPresenceStateBytes || !isRelayed(state)) return channel.publish(state);
        const name = `oversize-${oversize.size}`;
        oversize.set(name, state);
        return channel.publish({ oversize: name });
      },
      subscribe: (listener) => channel.subscribe((peers) => listener(peers.map((peer) => ({ ...peer, state: oversize.get(String(peer.state.oversize)) ?? peer.state })))),
    });
  });

/** The backend's repeating task that runs every `ms` never runs. */
const withoutTask = (isStopped: (ms: number) => boolean): FlawedBackend => ({
  options(options) {
    const clock = options.clock ?? systemClock;
    return { ...options, clock: { now: () => clock.now(), every: (ms, task) => (isStopped(ms) ? () => {} : clock.every(ms, task)) } };
  },
});

const presenceFlaws = {
  // Listens as the backend itself, which hears of every peer, this one included.
  "echoes-self": presenceFlaw(({ inside }) => (channel, documentId) => {
    const everyone = inside.presence(documentId);
    return {
      subscribe: (listener) => everyone.subscribe(listener),
      close() {
        everyone.close();
        channel.close();
      },
    };
  }),
  "publishes-out-of-order": presenceFlaw(() => {
    const random = seededRandom(1);
    return (channel) => ({
      async publish(state) {
        setTimeout(() => void channel.publish(state).catch(() => {}), Math.floor(random() * 20));
      },
    });
  }),
  "actor-from-state": changingPeers((peer) => {
    const claimed = peer.state.actor as { id?: unknown; kind?: unknown } | undefined;
    const isActor = typeof claimed?.id === "string" && (claimed.kind === "user" || claimed.kind === "agent" || claimed.kind === "system");
    return isActor ? { ...peer, actor: { id: claimed.id, kind: claimed.kind } as Actor } : peer;
  }),
  "name-from-state": changingPeers((peer) => (typeof peer.state.displayName === "string" ? { ...peer, displayName: peer.state.displayName } : peer)),
  "display-name-missing": changingPeers(({ displayName: _, ...peer }) => peer),
  "size-in-characters": relayingOversize((state) => JSON.stringify(state).length <= maxPresenceStateBytes),
  "oversize-relayed": relayingOversize(() => true),
  "oversize-silently-dropped": presenceFlaw(() => (channel) => ({
    publish: async (state) => (sizeOf(state) > maxPresenceStateBytes ? undefined : channel.publish(state)),
  })),
  "cap-too-low": presenceFlaw(() => (channel) => ({
    async publish(state) {
      if (sizeOf(state) > 1024) throw new BackendError("too-large", "presence state over the cap");
      return channel.publish(state);
    },
  })),
  "reader-presence-refused": presenceFlaw(({ accessFor }) => (channel, documentId, actor) => ({
    async publish(state) {
      if (accessFor(actor, documentId) === "read") throw new BackendError("forbidden", "read access only");
      return channel.publish(state);
    },
  })),
  "leave-ignored": presenceFlaw(({ memory }) => (channel) => ({
    publish: async (state) => (state === null ? undefined : channel.publish(state)),
    close: () => memory.drop(channel),
  })),
  "no-republish": withoutTask((ms) => ms === presenceTiming.republishMs),
  "never-stale": withoutTask((ms) => ms !== presenceTiming.republishMs),
} satisfies Record<string, FlawedBackend>;

// ---- Documents ----

const documentsFlaw = (replace: (sound: Sound) => NonNullable<Replacements["documents"]>): FlawedBackend => ({ replace: (sound) => ({ documents: replace(sound) }) });

/** Stores `doc` over whatever is there, through `store`. */
async function overwrite(store: DocumentStore, { inside }: Sound, documentId: string, doc: Doc): Promise<{ readonly version: string }> {
  for (;;) {
    const current = await inside.documents.load(documentId);
    try {
      return await store.save(documentId, doc, current?.version ?? null);
    } catch (error) {
      // Another save landed since the load: overwrite that one too.
      if (!(error instanceof BackendError) || error.kind !== "conflict") throw error;
    }
  }
}

const documentFlaws = {
  "missing-as-empty": documentsFlaw(() => (store) => ({ load: async (documentId) => (await store.load(documentId)) ?? { doc: { blocks: [] }, version: "" } })),
  // The save is refused, after it was stored.
  "reader-save-stored": documentsFlaw((sound) => (store, actor) => ({
    async save(documentId, doc, baseVersion) {
      if (sound.accessFor(actor, documentId) === "read") await overwrite(sound.inside.documents, sound, documentId, doc);
      return store.save(documentId, doc, baseVersion);
    },
  })),
  // Once a document exists, anyone who knows its id gets in.
  "access-checked-on-create-only": documentsFlaw(({ inside }) => (store) => ({
    load: async (documentId) => (await inside.documents.load(documentId)) ?? store.load(documentId),
    save: async (documentId, doc, baseVersion) => ((await inside.documents.load(documentId)) ? inside.documents : store).save(documentId, doc, baseVersion),
  })),
  "save-creates-missing": documentsFlaw(({ inside }) => (store) => ({
    save: async (documentId, doc, baseVersion) => store.save(documentId, doc, (await inside.documents.load(documentId)) ? baseVersion : null),
  })),
  "create-reuses-id": documentsFlaw((sound) => (store) => ({ create: async (doc) => ({ documentId: "draft", ...(await overwrite(store, sound, "draft", doc)) }) })),
  "create-not-stored": documentsFlaw(() => {
    let drafts = 0;
    return () => ({ create: async () => ({ documentId: `draft-${++drafts}`, version: `v${drafts}` }) });
  }),
  "load-hides-read-only": documentsFlaw(() => (store) => ({
    async load(documentId) {
      const loaded = await store.load(documentId);
      return loaded && { doc: loaded.doc, version: loaded.version };
    },
  })),
  "create-overwrites": documentsFlaw((sound) => (store) => ({
    save: (documentId, doc, baseVersion) => (baseVersion === null ? overwrite(store, sound, documentId, doc) : store.save(documentId, doc, baseVersion)),
  })),
  "ignores-version": documentsFlaw((sound) => (store) => ({ save: (documentId, doc) => overwrite(store, sound, documentId, doc) })),
  // Checks the version, waits, and then writes whatever the version is by then.
  "save-not-atomic": documentsFlaw((sound) => (store) => ({
    async save(documentId, doc, baseVersion) {
      const current = await sound.inside.documents.load(documentId);
      if ((current?.version ?? null) !== baseVersion) throw new BackendError("conflict", "the document changed since that version");
      await sleep(0);
      return overwrite(store, sound, documentId, doc);
    },
  })),
  // Every save was acknowledged but never written, so a restart loses it.
  "document-lost-on-restart": {
    replace() {
      const unwritten = new Set<string>();
      const lost = new Set<string>();
      return {
        documents: (store) => ({
          async load(documentId) {
            const loaded = await store.load(documentId);
            return lost.has(documentId) ? null : loaded;
          },
          async save(documentId, doc, baseVersion) {
            const saved = await store.save(documentId, doc, baseVersion);
            unwritten.add(documentId);
            lost.delete(documentId);
            return saved;
          },
        }),
        beforeRestart() {
          for (const documentId of unwritten) lost.add(documentId);
          unwritten.clear();
        },
      };
    },
  },
} satisfies Record<string, FlawedBackend>;

// ---- Comments ----

const commentsFlaw = (replace: (sound: Sound) => NonNullable<Replacements["comments"]>): FlawedBackend => ({ replace: (sound) => ({ comments: replace(sound) }) });

/** Whoever may read may also write. */
const readersMayWrite: FlawedBackend = {
  options: (options) => ({
    ...options,
    accessFor(actor, documentId) {
      const access = options.accessFor?.(actor, documentId) ?? "edit";
      return access === "read" ? "edit" : access;
    },
  }),
};

/** What a lookup of `id` in a plain object finds when nothing is stored under it: a member every object has, such as `constructor`. */
const foundInPlainObject = (id: string) => (({}) as Record<string, unknown>)[id] ?? null;

const isKind = (error: unknown, ...kinds: string[]) => error instanceof BackendError && kinds.includes(error.kind);

const commentFlaws = {
  "thread-missing-is-error": commentsFlaw(() => (store) => ({
    async get(threadId) {
      const thread = await store.get(threadId);
      if (thread === null) throw new BackendError("not-found", "no such thread");
      return thread;
    },
  })),
  "thread-ids-in-plain-object": commentsFlaw(() => (store) => ({
    get: async (threadId) => (await store.get(threadId)) ?? (foundInPlainObject(threadId) as Awaited<ReturnType<CommentStore["get"]>>),
  })),
  "thread-ids-repeat": commentsFlaw(() => (store) => ({ create: async (...thread) => ({ ...(await store.create(...thread)), id: "thread-1" }) })),
  "thread-anchor-trimmed": commentsFlaw(() => (store) => ({ create: (documentId, anchor, body) => store.create(documentId, { ...anchor, quote: anchor.quote.trim() }, body) })),
  "thread-list-mixes-documents": commentsFlaw(() => {
    const documentIds = new Set<string>();
    return (store) => ({
      create(documentId, anchor, body) {
        documentIds.add(documentId);
        return store.create(documentId, anchor, body);
      },
      async list(documentId) {
        const lists = await Promise.all([...new Set([documentId, ...documentIds])].map((each) => store.list(each)));
        return lists.flat();
      },
    });
  }),
  "thread-replies-newest-first": commentsFlaw(() => (store) => {
    const newestFirst = <T extends { readonly comments: readonly Comment[] }>(thread: T): T => ({ ...thread, comments: [...thread.comments].reverse() });
    return {
      async get(threadId) {
        const thread = await store.get(threadId);
        return thread && newestFirst(thread);
      },
      list: async (documentId) => (await store.list(documentId)).map(newestFirst),
    };
  }),
  // The next three cut what is too long instead of refusing it.
  "thread-body-cap-ignored": commentsFlaw(() => (store) => ({
    create: (documentId, anchor, body) => store.create(documentId, anchor, body.slice(0, commentLimits.maxBodyChars)),
    reply: (threadId, body) => store.reply(threadId, body.slice(0, commentLimits.maxBodyChars)),
  })),
  "thread-quote-cap-ignored": commentsFlaw(() => (store) => ({
    create: (documentId, anchor, body) => store.create(documentId, { ...anchor, quote: anchor.quote.slice(0, commentLimits.maxQuoteChars) }, body),
  })),
  "thread-block-id-cap-ignored": commentsFlaw(() => (store) => ({
    create: (documentId, anchor, body) => store.create(documentId, { ...anchor, blockId: anchor.blockId.slice(0, commentLimits.maxBlockIdChars) }, body),
  })),
  "thread-empty-body-accepted": commentsFlaw(() => (store) => ({
    create: (documentId, anchor, body) => store.create(documentId, anchor, body || " "),
    reply: (threadId, body) => store.reply(threadId, body || " "),
  })),
  // The checks refuse the thread, after it was stored.
  "thread-stored-before-checks": commentsFlaw(() => (store) => ({
    async create(documentId, anchor, body) {
      try {
        return await store.create(documentId, anchor, body);
      } catch (error) {
        if (isKind(error, "too-large", "invalid")) await store.create(documentId, { quote: "", blockId: "" }, "unchecked");
        throw error;
      }
    },
  })),
  "reply-to-missing-creates": commentsFlaw(() => (store, actor) => ({
    async reply(threadId, body) {
      try {
        return await store.reply(threadId, body);
      } catch (error) {
        if (!isKind(error, "not-found")) throw error;
        const thread = await store.create("", { quote: "", blockId: "" }, body);
        return { ...thread.comments[0]!, author: actor };
      }
    },
  })),
  "resolve-missing-ignored": commentsFlaw(() => (store) => ({
    async resolve(threadId, isResolved) {
      try {
        await store.resolve(threadId, isResolved);
      } catch (error) {
        if (!isKind(error, "not-found")) throw error;
      }
    },
  })),
  "thread-delete-ignored": commentsFlaw(() => () => ({ delete: async () => {} })),
  // Brought back as a new thread would be, without what was said or that it was resolved.
  "thread-restored-reopened": commentsFlaw(() => (store) => ({
    async delete(threadId, isDeleted) {
      await store.delete!(threadId, isDeleted);
      if (!isDeleted) await store.resolve(threadId, false);
    },
  })),
  "thread-delete-twice-is-error": commentsFlaw(() => (store) => ({
    async delete(threadId, isDeleted) {
      if (isDeleted && (await store.get(threadId)) === null) throw new BackendError("not-found", "no such thread");
      await store.delete!(threadId, isDeleted);
    },
  })),
  "thread-reader-delete-ignored": commentsFlaw(() => (store) => ({
    async delete(threadId, isDeleted) {
      try {
        await store.delete!(threadId, isDeleted);
      } catch (error) {
        if (!isKind(error, "forbidden")) throw error;
      }
    },
  })),
  "thread-reader-may-write": readersMayWrite,
} satisfies Record<string, FlawedBackend>;

// ---- Suggestion details ----

const detailsFlaw = (replace: (sound: Sound) => NonNullable<Replacements["suggestionDetails"]>): FlawedBackend => ({ replace: (sound) => ({ suggestionDetails: replace(sound) }) });

/** `put` stores what `change` makes of its input. */
const changingInput = (change: (input: SuggestionDetailsInput) => SuggestionDetailsInput) =>
  detailsFlaw(() => (store) => ({ put: (documentId, suggestionId, input) => store.put(documentId, suggestionId, change(input)) }));

const detailsCaps = suggestionDetailsLimits;

const detailsFlaws = {
  "details-missing-is-error": detailsFlaw(() => (store) => ({
    async get(documentId, suggestionId) {
      const details = await store.get(documentId, suggestionId);
      if (details === null) throw new BackendError("not-found", "no details for this suggestion");
      return details;
    },
  })),
  "details-ids-in-plain-object": detailsFlaw(() => (store) => ({
    get: async (documentId, suggestionId) => (await store.get(documentId, suggestionId)) ?? (foundInPlainObject(suggestionId) as Awaited<ReturnType<SuggestionDetailsStore["get"]>>),
  })),
  "details-put-merges": detailsFlaw(() => (store) => ({
    async put(documentId, suggestionId, input) {
      const { kind, reason, alternatives, skill } = (await store.get(documentId, suggestionId)) ?? {};
      const before = { ...(kind === undefined ? {} : { kind }), ...(reason === undefined ? {} : { reason }), ...(alternatives === undefined ? {} : { alternatives }), ...(skill === undefined ? {} : { skill }) };
      return store.put(documentId, suggestionId, { ...before, ...input });
    },
  })),
  "details-shared-across-documents": detailsFlaw(() => (store) => ({
    put: (_, suggestionId, input) => store.put("", suggestionId, input),
    get: (_, suggestionId) => store.get("", suggestionId),
    list: () => store.list(""),
  })),
  // A kind that is too long is taken for one that isn't a kind at all.
  "details-kind-cap-ignored": detailsFlaw(() => (store) => ({
    async put(documentId, suggestionId, input) {
      if (input.kind !== undefined && input.kind.length > detailsCaps.maxKindChars) throw new BackendError("invalid", "a kind is one line of text");
      return store.put(documentId, suggestionId, input);
    },
  })),
  "details-kind-unchecked": detailsFlaw(() => (store) => ({
    async put(documentId, suggestionId, input) {
      const { kind, ...rest } = input;
      if (kind === undefined || kind.length > detailsCaps.maxKindChars || isSuggestionKind(kind)) return store.put(documentId, suggestionId, input);
      return { ...(await store.put(documentId, suggestionId, rest)), kind };
    },
  })),
  "details-kind-dropped": changingInput(({ kind: _, ...input }) => input),
  "details-skill-dropped": changingInput(({ skill: _, ...input }) => input),
  // The next four cut what is too long instead of refusing it.
  "details-reason-cap-ignored": changingInput((input) => (input.reason === undefined ? input : { ...input, reason: input.reason.slice(0, detailsCaps.maxReasonChars) })),
  "details-skill-cap-ignored": changingInput((input) => (input.skill === undefined ? input : { ...input, skill: input.skill.slice(0, detailsCaps.maxSkillChars) })),
  "details-alternatives-count-ignored": changingInput((input) => (input.alternatives === undefined ? input : { ...input, alternatives: input.alternatives.slice(0, detailsCaps.maxAlternatives) })),
  "details-alternative-cap-ignored": changingInput((input) =>
    input.alternatives === undefined ? input : { ...input, alternatives: input.alternatives.map((alternative) => alternative.slice(0, detailsCaps.maxAlternativeChars)) },
  ),
  "details-bad-id-accepted": detailsFlaw(() => (store) => ({
    async put(documentId, suggestionId, input) {
      try {
        return await store.put(documentId, suggestionId, input);
      } catch (error) {
        if (!isKind(error, "invalid")) throw error;
        return { ...(await store.put(documentId, "accepted-anyway", input)), suggestion: suggestionId };
      }
    },
  })),
  // The checks refuse the details, after they were stored.
  "details-stored-before-checks": detailsFlaw(() => (store) => ({
    async put(documentId, suggestionId, input) {
      try {
        return await store.put(documentId, suggestionId, input);
      } catch (error) {
        if (isKind(error, "too-large")) await store.put(documentId, suggestionId, { reason: "unchecked" });
        throw error;
      }
    },
  })),
  "details-reader-may-write": readersMayWrite,
} satisfies Record<string, FlawedBackend>;

// ---- Uploads ----

const assetsFlaw = (replace: () => NonNullable<Replacements["assets"]>): FlawedBackend => ({ replace: () => ({ assets: replace() }) });

const assetFlaws = {
  "asset-not-stored": assetsFlaw(() => (store) => ({
    async upload(file, about) {
      const uploaded = await store.upload(file, about);
      await store.remove!(uploaded.url, about);
      return uploaded;
    },
  })),
  "asset-same-bytes-one-address": assetsFlaw(() => {
    const addresses = new Map<string, string>();
    return (store) => ({
      async upload(file, about) {
        const key = `${about.documentId} ${keyOf(new Uint8Array(await file.arrayBuffer()))}`;
        const url = addresses.get(key) ?? (await store.upload(file, about)).url;
        addresses.set(key, url);
        return { url };
      },
    });
  }),
  "asset-remove-ignored": assetsFlaw(() => () => ({ remove: async () => {} })),
  "asset-remove-unchecked": assetsFlaw(() => {
    const documentOf = new Map<string, string>();
    return (store) => ({
      async upload(file, about) {
        const uploaded = await store.upload(file, about);
        documentOf.set(uploaded.url, about.documentId);
        return uploaded;
      },
      remove: (url, { documentId }) => store.remove!(url, { documentId: documentOf.get(url) ?? documentId }),
    });
  }),
  "asset-reader-may-write": readersMayWrite,
} satisfies Record<string, FlawedBackend>;

// ---- Every contract ----

/** An actor whose access is `from` is treated as one whose access is `to`. */
const mistakingAccess = (from: Access, to: Access): FlawedBackend => ({
  options: (options) => ({
    ...options,
    accessFor(actor, documentId) {
      const access = options.accessFor?.(actor, documentId) ?? "edit";
      return access === from ? to : access;
    },
  }),
});

const flaws = {
  ...updateFlaws,
  ...presenceFlaws,
  ...documentFlaws,
  ...commentFlaws,
  ...detailsFlaws,
  ...assetFlaws,
  "no-access-as-unauthorized": mistakingAccess("none", "signed-out"),
  "signed-out-as-forbidden": mistakingAccess("signed-out", "none"),
} satisfies Record<string, FlawedBackend>;

/** A way to break one rule. */
export type Flaw = keyof typeof flaws;

/** The memory backend with one flaw. */
export function createFlawedMemoryBackend(options: MemoryBackendOptions, flaw: Flaw): MemoryBackend {
  const flawed: FlawedBackend = flaws[flaw];
  const accessFor = options.accessFor ?? (() => "edit" as const);
  const changed = flawed.options?.(options) ?? options;
  const insider: Actor = { kind: "system", id: "backend" };
  const memory = createMemoryBackend({ ...changed, accessFor: (actor, documentId) => (actor === insider ? "edit" : (changed.accessFor?.(actor, documentId) ?? "edit")) });
  const inside = memory.backend({ actor: insider });
  const replacements = flawed.replace?.({
    memory,
    maxUpdateBytes: options.maxUpdateBytes ?? 1024 * 1024,
    accessFor,
    inside: { documents: inside.documents!, updates: (documentId) => inside.updates!(documentId), presence: (documentId) => inside.presence!(documentId) },
  });
  /** The sound channel behind each flawed one, for `drop`. */
  const soundChannels = new WeakMap<PresenceChannel, PresenceChannel>();
  return {
    assets(identity) {
      const store = memory.assets(identity);
      return withReplaced(store, replacements?.assets?.(store));
    },
    readAsset: (url) => memory.readAsset(url),
    backend(identity) {
      const { actor } = identity;
      const sound = memory.backend(identity);
      return {
        identity,
        documents: withReplaced(sound.documents!, replacements?.documents?.(sound.documents!, actor)),
        updates(documentId) {
          const channel = sound.updates!(documentId);
          return withReplaced(channel, replacements?.updates?.(channel, documentId, actor));
        },
        presence(documentId) {
          const channel = sound.presence!(documentId);
          const replaced = withReplaced(channel, replacements?.presence?.(channel, documentId, actor));
          soundChannels.set(replaced, channel);
          return replaced;
        },
        comments: withReplaced(sound.comments!, replacements?.comments?.(sound.comments!, actor)),
        suggestionDetails: withReplaced(sound.suggestionDetails!, replacements?.suggestionDetails?.(sound.suggestionDetails!, actor)),
      };
    },
    async restart() {
      replacements?.beforeRestart?.();
      await memory.restart();
    },
    backup: (documentId) => memory.backup(documentId),
    drop: (channel) => memory.drop(soundChannels.get(channel) ?? channel),
  };
}
