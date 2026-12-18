// The @molat/backend UpdateChannel on Appwrite TablesDB and Realtime. Updates are rows; live updates are Realtime
// row-create events.
//
// Realtime is fast but not guaranteed: it misses what happens before its socket is up, and during a reconnect. So
// while anyone is subscribed, the channel also polls for rows past the last one it has seen, and delivers those
// Realtime missed (duplicates are harmless, but it skips the ones Realtime already brought).
//
// No cursor may skip an update (docs/backend/update-channel.md), so seqs must commit in order with no gaps. Appwrite
// has no row lock to take the next seq under, so a client claims seq n+1 only after it has seen n, and a unique
// index on (documentId, seq) lets exactly one claim win. Seq n+1 therefore can't exist before n does.
import { BackendError, type ChannelStatus, type UpdateChannel } from "@molat/backend";
import { Channel, ID, Query, TablesDB, type Models } from "appwrite";
import { fromBase64, toBase64 } from "./base64.ts";
import { backendErrorFrom, createSession, randomId, settingsOf, type AppwriteProject } from "./session.ts";

/** The `updates` table: (documentId, seq) unique, `bytes` as base64. */
export const updatesTable = "updates";
/** The `incarnations` table: one row per document, `documentId` unique. An operator's restore sets a new one. */
export const incarnationsTable = "incarnations";

/** 512 KiB: base64 makes it 699 052 characters, under the 700 000-character `bytes` column the setup creates. */
export const defaultMaxUpdateBytes = 512 * 1024;

/** The cursor of a document nothing was ever sent to: it covers nothing, so it is valid under any incarnation. */
const emptyCursor = "-:0";
const cursorPattern = /^([A-Za-z0-9]{1,36}):(\d{1,15})$/;
const pageRows = 100;
const maxClaims = 25;

type UpdateRow = Models.Row & { readonly documentId: string; readonly seq: number; readonly bytes: string };
type IncarnationRow = Models.Row & { readonly documentId: string; readonly incarnation: string };

export interface AppwriteUpdateOptions {
  /** Largest update accepted. Default 512 KiB; the `bytes` column must hold 4/3 of it. */
  readonly maxUpdateBytes?: number;
  /** How often a subscribed channel looks for updates Realtime missed. Default 3 s. */
  readonly pollMs?: number;
}

export function createAppwriteUpdateChannel(project: AppwriteProject & AppwriteUpdateOptions, documentId: string): UpdateChannel {
  const settings = settingsOf(project);
  const session = createSession(settings);
  const tables = new TablesDB(settings.client);
  const maxUpdateBytes = project.maxUpdateBytes ?? defaultMaxUpdateBytes;
  const { databaseId } = settings;
  const statusListeners = new Set<(status: ChannelStatus) => void>();
  const updateListeners = new Set<(updates: readonly Uint8Array[]) => void>();
  let status: ChannelStatus = { state: "connecting" };
  let isClosed = false;
  let rejectPending: ((error: BackendError) => void)[] = [];
  const pollMs = project.pollMs ?? 3000;
  // Rows Realtime delivered that the poll hasn't passed yet, so the poll doesn't deliver them again.
  const deliveredLive = new Set<string>();
  let stopPolling: (() => void) | undefined;
  // The last seq the channel's own loadSince returned. A row that lands after it and before the poll's first look
  // reaches the editor through the poll instead of waiting for the editor's next periodic loadSince.
  let loadedSeq: number | undefined;

  function setStatus(next: ChannelStatus): void {
    if (status.state === "closed") return;
    status = next;
    for (const listener of [...statusListeners]) listener(status);
  }

  /** Runs `work` until it settles or the channel closes; a close rejects it with `offline`. */
  function whileOpen<T>(work: Promise<T>): Promise<T> {
    if (isClosed) return Promise.reject(new BackendError("offline", "the channel is closed"));
    return new Promise<T>((resolve, reject) => {
      rejectPending.push(reject);
      work.then(resolve, reject).finally(() => (rejectPending = rejectPending.filter((pending) => pending !== reject)));
    });
  }

  const ofDocument = (table: string, ...queries: string[]) => ({ databaseId, tableId: table, queries: [Query.equal("documentId", documentId), ...queries] });

  async function incarnation(): Promise<string | undefined> {
    const found = await tables.listRows<IncarnationRow>(ofDocument(incarnationsTable, Query.limit(1)));
    return found.rows[0]?.incarnation;
  }

  async function lastSeq(): Promise<number> {
    const found = await tables.listRows<UpdateRow>(ofDocument(updatesTable, Query.orderDesc("seq"), Query.limit(1)));
    return found.rows[0]?.seq ?? 0;
  }

  /** The document's incarnation, made on its first send. Two first sends race on the unique index; both then read the winner's. */
  async function ensureIncarnation(): Promise<void> {
    if ((await incarnation()) !== undefined) return;
    try {
      await tables.createRow({ databaseId, tableId: incarnationsTable, rowId: ID.unique(), data: { documentId, incarnation: randomId() } });
    } catch (error) {
      if (backendErrorFrom(error).kind !== "conflict") throw error;
    }
  }

  function deliver(row: UpdateRow): void {
    const update = typeof row.bytes === "string" ? fromBase64(row.bytes) : undefined;
    if (update !== undefined) for (const listener of [...updateListeners]) listener([update]);
  }

  // Live updates: every row created in the table, of which this channel keeps its document's. They carry no cursor.
  const unsubscribe = settings.client.subscribe<UpdateRow>(Channel.tablesdb(databaseId).table(updatesTable).row().toString(), (event) => {
    const row = event.payload;
    if (row?.documentId !== documentId || !event.events.some((name) => name.endsWith(".create")) || updateListeners.size === 0) return;
    if (deliveredLive.size > 10_000) deliveredLive.clear();
    deliveredLive.add(row.$id);
    deliver(row);
  });

  /** Polls while subscribed, from where the channel's last loadSince ended (or the newest row, with no load). Its mark moves only by what it lists, which has no gaps, so it never passes a missed row. */
  function startPolling(): () => void {
    let isStopped = false;
    let mark: number | undefined;
    let sleeping: ReturnType<typeof setTimeout> | undefined;
    let wake = () => {};
    void (async () => {
      while (!isStopped && !isClosed) {
        try {
          if (mark === undefined) mark = loadedSeq ?? (await tracked(session.run(() => lastSeq())));
          else {
            const page = await tracked(session.run(() => tables.listRows<UpdateRow>(ofDocument(updatesTable, Query.greaterThan("seq", mark!), Query.orderAsc("seq"), Query.limit(pageRows)))));
            for (const row of page.rows) {
              if (isStopped || !Number.isSafeInteger(row.seq)) break;
              if (!deliveredLive.delete(row.$id)) deliver(row);
              mark = row.seq;
            }
          }
        } catch {
          // Status and the editor's own loadSince deal with errors; the poll tries again next time.
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          sleeping = setTimeout(resolve, pollMs);
        });
      }
    })();
    return () => {
      isStopped = true;
      clearTimeout(sleeping);
      wake();
    };
  }

  // Status follows what Appwrite last said. Online once it says who this is and that they may read; offline (or
  // unavailable) when a call fails for that reason, and online again on the next call that succeeds. While offline,
  // the channel asks again with growing backoff, so it comes back by itself.
  let isReadOnly = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;

  function noteSuccess(): void {
    retries = 0;
    if (status.state !== "online") setStatus({ state: "online", isReadOnly, limits: { maxUpdateBytes } });
  }

  function noteFailure(cause: unknown, isSend: boolean): void {
    const error = backendErrorFrom(cause);
    // Refusals of one call, not of the channel: a reader's send, an oversize update, a stale cursor.
    if (isClosed || error.kind === "too-large" || error.kind === "conflict" || error.kind === "invalid" || (isSend && error.kind === "forbidden" && isReadOnly)) return;
    setStatus({ state: "offline", isReadOnly, limits: { maxUpdateBytes }, error });
    if ((error.kind === "offline" || error.kind === "unavailable" || error.kind === "rate-limited") && retryTimer === undefined) {
      const delay = Math.max(error.retryAfterMs ?? 0, Math.min(30_000, 1000 * 2 ** Math.min(retries++, 5)));
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        probe();
      }, delay);
    }
  }

  /** Records how a call went in `status`, and passes its result or error on. */
  function tracked<T>(work: Promise<T>, isSend = false): Promise<T> {
    return work.then(
      (result) => {
        noteSuccess();
        return result;
      },
      (error: unknown) => {
        noteFailure(error, isSend);
        throw error;
      },
    );
  }

  function probe(): void {
    if (isClosed) return;
    void tracked(
      session.run(async (user) => {
        isReadOnly = !user.isEditor;
        await incarnation();
      }),
    ).catch(() => {});
  }
  probe();

  return {
    get status() {
      return status;
    },
    limits: { maxUpdateBytes },

    onStatus(listener) {
      statusListeners.add(listener);
      return () => void statusListeners.delete(listener);
    },

    subscribe(listener) {
      updateListeners.add(listener);
      stopPolling ??= startPolling();
      return () => {
        updateListeners.delete(listener);
        if (updateListeners.size === 0) {
          stopPolling?.();
          stopPolling = undefined;
        }
      };
    },

    send(update) {
      if (update.byteLength > maxUpdateBytes) return Promise.reject(new BackendError("too-large", `the update is over ${maxUpdateBytes} bytes`));
      const bytes = toBase64(update);
      return whileOpen(
        tracked(session.run(async () => {
          await ensureIncarnation();
          for (let claim = 0; claim < maxClaims; claim++) {
            const seq = (await lastSeq()) + 1;
            try {
              await tables.createRow({ databaseId, tableId: updatesTable, rowId: ID.unique(), data: { documentId, seq, bytes } });
              return;
            } catch (error) {
              // Another client claimed this seq first: look again.
              if (backendErrorFrom(error).kind !== "conflict") throw error;
              if (claim > 2) await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * claim));
            }
          }
          throw new BackendError("unavailable", "too many clients are sending to this document at once", { retryAfterMs: 500 });
        }), true),
      );
    },

    loadSince(cursor) {
      return whileOpen(
        tracked(session.run(async () => {
          let since = 0;
          const current = await incarnation();
          if (cursor !== null && cursor !== emptyCursor) {
            const match = cursorPattern.exec(cursor);
            if (!match || match[1] !== current || Number(match[2]) > (await lastSeq())) {
              throw new BackendError("invalid", "this cursor wasn't issued for the document's current incarnation");
            }
            since = Number(match[2]);
          }
          const updates: Uint8Array[] = [];
          for (;;) {
            const page = await tables.listRows<UpdateRow>(ofDocument(updatesTable, Query.greaterThan("seq", since), Query.orderAsc("seq"), Query.limit(pageRows)));
            for (const row of page.rows) {
              const update = typeof row.bytes === "string" && Number.isSafeInteger(row.seq) ? fromBase64(row.bytes) : undefined;
              if (update === undefined) throw new BackendError("invalid", "Appwrite holds a malformed update row");
              updates.push(update);
              since = row.seq;
            }
            if (page.rows.length < pageRows) break;
          }
          loadedSeq = since;
          return { updates, cursor: current === undefined ? emptyCursor : `${current}:${since}` };
        })),
      );
    },

    close() {
      if (isClosed) return;
      isClosed = true;
      unsubscribe();
      stopPolling?.();
      clearTimeout(retryTimer);
      for (const reject of rejectPending) reject(new BackendError("offline", "the channel is closed"));
      rejectPending = [];
      setStatus({ state: "closed" });
      statusListeners.clear();
      updateListeners.clear();
    },
  };
}
