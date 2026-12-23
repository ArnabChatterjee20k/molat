import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { defaultMaxUpdateBytes } from "@molat/backend";
import { splitUnderLimit } from "./update-batches.ts";
import type { WebSocketConstructor } from "./platform.ts";

/** Message tags on the wire, as molat-server reads them: a varUint tag, then the y-protocols payload. */
export const messageType = { sync: 0, awareness: 1, queryAwareness: 3, saved: 100 } as const;

/**
 * Offered next to `molat`: the server then sends `saved` messages, each a varuint count of this connection's sync
 * update messages (step 2 or update) that are stored durably. The server never selects it, so its use is learned
 * from the first valid count.
 */
export const savedSubprotocol = "molat.saved";

/** A count is read from at most this many bytes (56 bits): enough for any real count, and a longer run is malformed. */
const maxCountBytes = 8;

/** The largest message, update or state vector accepted from the server or another tab. */
export const maxMessageBytes = 64 * 1024 * 1024;

/** Deepest nesting accepted in a presence state; deeper JSON would overflow the stack when re-encoded. */
const maxPresenceDepth = 64;

/** Close codes molat-server sends besides the standard ones. */
export const closeCode = {
  malformedMessage: 4400,
  authorizationExpired: 4401,
  readOnly: 4403,
  /** An edit would grow the document past the server's size limit; resending it won't help. */
  documentTooLarge: 4413,
  /** Too many messages, bytes or connections; retry later. */
  rateLimited: 4429,
} as const;

/**
 * What the connection does when the server closes with a code, in one table so it follows #107's ranges:
 * 4400-4499 don't retry, 4500-4599 retry later.
 * - `too-large`: stop until `retry()` (4413, and 1009 for a message over the server's limit): resending fails again.
 * - `refresh-token`: refresh the token and retry once (4401).
 * - `read-only`: reconnect read-only (4403).
 * - `rate-limited`: retry after the server's hint or a growing floor (4429 today; 4529 once #107 moves it).
 * - `stop`: any other 44xx; no retries (`refused`).
 * - `retry`: everything else, 45xx included: retry with backoff.
 */
export type CloseRule = "too-large" | "refresh-token" | "read-only" | "rate-limited" | "stop" | "retry";

export function closeRuleOf(code: number): CloseRule {
  if (code === closeCode.documentTooLarge || code === 1009) return "too-large";
  if (code === closeCode.authorizationExpired) return "refresh-token";
  if (code === closeCode.readOnly) return "read-only";
  if (code === closeCode.rateLimited || code === 4529) return "rate-limited";
  if (code >= 4400 && code <= 4499) return "stop";
  return "retry";
}

/** The longest `retry-after` hint honoured, so a wrong hint can't park the connection for hours. */
export const maxRetryHintMs = 10 * 60_000;
/** The shortest wait after a rate limit, whatever the hint says, so a hint of 0 can't make a hot loop. */
const minRetryHintMs = 1_000;
/** A 4429 this long after the previous one starts the rate-limit backoff over. */
const rateLimitMemoryMs = 5 * 60_000;

/** The subprotocol molat-server selects. The token rides along as `molat.token.<token>` and is never echoed back. */
export const subprotocol = "molat";
const tokenProtocolPrefix = "molat.token.";

/** Where a token comes from. A function is called before every connection attempt, so it can refresh. */
export type TokenSource = string | (() => string | Promise<string>);

/**
 * - `idle`: created, not started.
 * - `connecting`: opening a socket (or fetching a token for it).
 * - `syncing`: open, the first exchange with the server isn't confirmed yet.
 * - `open`: the server has everything we had when we connected.
 * - `waiting`: closed, a retry is scheduled.
 * - `paused`: closed because the host is offline; `resume` connects again.
 * - `refused`: the server refused this client for good (a 4403 while read-only, or a 44xx without a rule); no retries.
 * - `unauthorized`: access is gone (4401 twice in a row, or a fresh token refused); no retries. The app should
 *   ask the user to sign in again and open a new provider.
 * - `invalid-token`: the token has characters a subprotocol can't carry (see `isSendableToken`); no retries.
 * - `too-large`: the server refused a message or edit as too large (4413, or 1009 for a message over its limit).
 *   Resending the same edits can't help, so it stops; `retry()` connects again (e.g. after content was deleted elsewhere).
 * - `closed`: stopped on purpose; final.
 *
 * A 4403 (the server lowered this user's role) is not a state: the connection reconnects at once read-only
 * (`isReadOnly`), sends no edits, never claims them confirmed, and keeps receiving updates.
 *
 * `start` and `resume` connect from idle, waiting or paused. `pause` works from any state but refused and closed.
 */
export type ConnectionState =
  | "idle"
  | "connecting"
  | "syncing"
  | "open"
  | "waiting"
  | "paused"
  | "refused"
  | "unauthorized"
  | "invalid-token"
  | "too-large"
  | "closed";

export interface ConnectionTiming {
  /** First retry delay; doubles per failed attempt, with jitter. */
  initialRetryDelayMs: number;
  maxRetryDelayMs: number;
  /** With nothing heard from the server for this long, ask it for a reply. */
  heartbeatIntervalMs: number;
  /** A request the server hasn't answered in this long means the connection is dead. */
  replyTimeoutMs: number;
  /** Edits are confirmed in batches: one round trip after this long. */
  confirmDelayMs: number;
  /**
   * A 4401 gets one refresh-and-retry. Another 4401 within this long after it means access is gone
   * (`unauthorized`); later ones (a token that expired again after a good session) get a retry of their own.
   */
  authorizationRetryWindowMs: number;
  /**
   * After a 4429 (rate limited), the first retry waits at least this long; each further 4429 doubles it up to
   * `maxRetryDelayMs`, even if connections synced in between. A `retry-after=<seconds>` hint in the close reason wins.
   */
  rateLimitDelayMs: number;
}

/** The server's last rate limit on this document, kept so a new connection (another tab, a reload) honours it. */
export interface RateLimit {
  /** No connection before this (epoch ms). */
  until: number;
  /** Rate limits in a row, none more than `rateLimitMemoryMs` apart; a successful sync doesn't reset it. */
  strikes: number;
  /** When the last one arrived (epoch ms). */
  at: number;
}

export interface ServerConnectionOptions extends ConnectionTiming {
  /** Server base URL (ws: or wss:). The document is served at `<url>/collab/<documentId>`. */
  url: string;
  documentId: string;
  token: TokenSource | undefined;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  WebSocket: WebSocketConstructor;
  /** Origin given to updates and presence that came from the server. */
  serverOrigin: unknown;
  /** The edit count to confirm: every edit up to it has been applied to `doc`. */
  editCount(): number;
  /** The awareness client ids of this browser's tabs, re-announced on every new connection. */
  localAwarenessClients(): number[];
  onConfirmed(editCount: number): void;
  /** A rate limit an earlier connection received, to honour from the start. */
  rateLimit?: RateLimit | null;
  /** Called on every rate limit, so it can be kept for the next connection. */
  onRateLimited?(rateLimit: RateLimit): void;
  onState(state: ConnectionState): void;
  /** Presence from the server, as received, for other tabs. */
  onRemoteAwareness(update: Uint8Array): void;
}

/** A WebSocket to molat-server for one document that reconnects until stopped. */
export class ServerConnection {
  private readonly options: ServerConnectionOptions;
  private socket: WebSocket | null = null;
  private state: ConnectionState = "idle";
  private failedAttempts = 0;
  /** The last rate limit; `start` and `resume` wait it out too. */
  private rateLimit: RateLimit = { until: 0, strikes: 0, at: 0 };
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private replyTimer: ReturnType<typeof setTimeout> | undefined;
  private confirmTimer: ReturnType<typeof setTimeout> | undefined;
  /** One entry per sync step 1 we sent; the server answers each with one step 2, in order. Null marks the handshake. */
  private awaitingReplies: (number | null)[] = [];
  /** Sync update messages (step 2 or update) sent on this connection: what the server's `saved` counts count. */
  private updatesSent = 0;
  /** The largest valid `saved` count this connection received. */
  private savedCount = 0;
  /** True once a valid `saved` count arrived on this connection: confirmations then wait for counts, not step 2s. */
  private isCountingSaved = false;
  /** Confirmations waiting for a count: once `updatesSent` reached `updates`, the edits up to `editCount` are stored. */
  private awaitingCounts: { updates: number; editCount: number }[] = [];
  private lastHeardAt = 0;
  private hasAnsweredServer = false;
  private isReadOnlyNow = false;
  /** When the last 4401 arrived, or null. */
  private lastAuthorizationCloseAt: number | null = null;
  /** This attempt retries a 4401 with a fresh token: if it fails before opening, access is gone. */
  private isRetryingAuthorization = false;
  private hasOpened = false;
  /** Bumped per socket, so events from an old socket are ignored. */
  private generation = 0;

  constructor(options: ServerConnectionOptions) {
    this.options = options;
    if (options.rateLimit) this.rateLimit = { ...options.rateLimit, until: Math.min(options.rateLimit.until, Date.now() + maxRetryHintMs) };
  }

  get currentState(): ConnectionState {
    return this.state;
  }

  /** True once the server lowered this user's role (4403): connected read-only from then on. */
  get isReadOnly(): boolean {
    return this.isReadOnlyNow;
  }

  start(): void {
    if (this.canConnect()) this.connectUnlessRateLimited();
  }

  /** Connects now, skipping any backoff, e.g. when the network comes back. No-op while connected or connecting. */
  resume(): void {
    if (!this.canConnect()) return;
    this.failedAttempts = 0;
    this.connectUnlessRateLimited();
  }

  /** Connects, or waits out a rate limit first: a new tab, a reload or the network coming back doesn't make the server ready sooner. */
  private connectUnlessRateLimited(): void {
    const wait = this.rateLimit.until - Date.now();
    if (wait <= 0) return void this.connect();
    if (this.state === "waiting" && this.retryTimer) return;
    this.setState("waiting");
    this.retryTimer = setTimeout(() => void this.connect(), wait);
  }

  /** Closes the socket until `resume` (the host reports it is offline). */
  pause(): void {
    // Too large stays too large offline and back: only `retry()` leaves it, or the same edits go out again.
    if (this.isFinal() || this.state === "too-large") return;
    this.closeSocket();
    this.setState("paused");
  }

  /** Connects again after a stop for a reason that may have gone away (`too-large`). No-op otherwise. */
  retry(): void {
    if (this.state !== "too-large") return;
    this.failedAttempts = 0;
    void this.connect();
  }

  stop(): void {
    this.closeSocket();
    this.setState("closed");
  }

  /** A state no event leaves. */
  private isFinal(): boolean {
    return this.state === "closed" || this.state === "refused" || this.state === "unauthorized" || this.state === "invalid-token";
  }

  private canConnect(): boolean {
    return this.state === "idle" || this.state === "waiting" || this.state === "paused";
  }

  sendUpdate(update: Uint8Array): void {
    // Before the server has joined us, edits wait: the step 2 we answer its step 1 with carries them, merged.
    if (!this.isOpen() || !this.hasAnsweredServer || this.isReadOnlyNow) return;
    this.sendInParts(update, syncProtocol.messageYjsUpdate);
    this.scheduleConfirmation();
  }

  /**
   * Sends an update as one message, or, when it is large (a long document pasted at once), as several the server
   * takes: it closes the connection on a message over its limit. The first part has `syncType`, the others follow as updates.
   */
  private sendInParts(update: Uint8Array, syncType: number): void {
    splitUnderLimit(update, defaultMaxUpdateBytes).forEach((part, i) => {
      this.send(syncMessage(i === 0 ? syncType : syncProtocol.messageYjsUpdate, part));
      this.countUpdateSent();
    });
  }

  sendAwareness(update: Uint8Array): void {
    if (!this.isOpen() || !this.hasAnsweredServer) return;
    this.send(awarenessMessage(update));
  }

  /** Asks the server to confirm every edit so far right away, skipping the batching delay. */
  confirmNow(): void {
    if (!this.isOpen() || !this.hasAnsweredServer) return;
    clearTimeout(this.confirmTimer);
    this.confirmTimer = undefined;
    this.requestConfirmation(this.confirmableCount());
  }

  /** Asks the server to confirm edits soon. */
  scheduleConfirmation(): void {
    if (!this.isOpen() || !this.hasAnsweredServer || this.isReadOnlyNow || this.confirmTimer) return;
    this.confirmTimer = setTimeout(() => {
      this.confirmTimer = undefined;
      this.requestConfirmation(this.confirmableCount());
    }, this.options.confirmDelayMs);
  }

  private async connect(): Promise<void> {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const generation = ++this.generation;
    this.setState("connecting");
    let token: string | undefined;
    try {
      token = await resolveToken(this.options.token);
    } catch {
      if (generation === this.generation) this.scheduleRetry();
      return;
    }
    if (generation !== this.generation) return;
    // The WebSocket constructor would throw on it, and every retry would too.
    if (token !== undefined && !isSendableToken(token)) return this.setState("invalid-token");
    this.hasOpened = false;
    // The token goes in the subprotocol list, never the URL, which proxies and access logs can record.
    const protocols = token === undefined ? [subprotocol, savedSubprotocol] : [subprotocol, savedSubprotocol, tokenProtocolPrefix + token];
    let socket: WebSocket;
    try {
      socket = new this.options.WebSocket(documentUrl(this.options.url, this.options.documentId), protocols);
    } catch {
      this.scheduleRetry();
      return;
    }
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => {
      if (generation === this.generation) this.onOpen();
    };
    socket.onmessage = (event: MessageEvent) => {
      if (generation === this.generation && event.data instanceof ArrayBuffer) this.onMessage(new Uint8Array(event.data));
    };
    socket.onclose = (event: CloseEvent) => {
      if (generation === this.generation) this.onClose(event.code, event.reason);
    };
    socket.onerror = () => {
      // A close event always follows; handled there.
    };
  }

  private onOpen(): void {
    if (this.socket?.protocol !== subprotocol) {
      // Not molat-server (or one that predates the subprotocol): this attempt failed.
      const socket = this.socket;
      this.generation += 1;
      this.socket = null;
      // close() accepts only 1000 and 3000-4999; 1002 would throw and leave this attempt hanging.
      socket?.close(1000, "unsupported subprotocol");
      this.onClose(1002);
      return;
    }
    this.hasOpened = true;
    this.isRetryingAuthorization = false;
    this.setState("syncing");
    this.lastHeardAt = Date.now();
    this.hasAnsweredServer = false;
    this.resetCounts();
    this.awaitingReplies = [];
    this.requestReply(null);
    this.heartbeatTimer = setInterval(() => {
      const isQuiet = Date.now() - this.lastHeardAt >= this.options.heartbeatIntervalMs;
      if (this.hasAnsweredServer && this.awaitingReplies.length === 0 && isQuiet) {
        // With counts, edits are confirmed by them; this request only checks that the server still answers.
        this.requestReply(this.isCountingSaved ? null : this.confirmableCount());
      }
    }, Math.max(1, Math.floor(this.options.heartbeatIntervalMs / 2)));
  }

  private onMessage(message: Uint8Array): void {
    this.lastHeardAt = Date.now();
    try {
      if (message.byteLength > maxMessageBytes) throw new Error("message too large");
      const decoder = decoding.createDecoder(message);
      const type = decoding.readVarUint(decoder);
      if (type === messageType.sync) this.onSyncMessage(decoder);
      else if (type === messageType.awareness) this.onAwarenessMessage(decoding.readVarUint8Array(decoder));
      else if (type === messageType.saved) this.onSavedMessage(decoder);
      // Other tags (e.g. a future one) are ignored, as y-protocols peers do.
    } catch {
      // A message we can't read: reconnect and let the handshake repair the state. Our own 4400 isn't the
      // server's "don't retry", so the socket is dropped here rather than through its close event.
      this.abandonSocket(closeCode.malformedMessage, "malformed message");
    }
  }

  /** Throws on anything malformed; the caller drops the connection. */
  private onSyncMessage(decoder: decoding.Decoder): void {
    const syncType = decoding.readVarUint(decoder);
    const payload = decoding.readVarUint8Array(decoder);
    const { doc, serverOrigin } = this.options;
    if (syncType === syncProtocol.messageYjsSyncStep1) {
      // The server's state vector: send everything it lacks, then ask it to confirm. Read-only, send
      // nothing (the server would refuse local edits again), but still answer the handshake.
      const stateVector = readStateVector(payload);
      const update = this.isReadOnlyNow ? emptyUpdate : Y.encodeStateAsUpdate(doc, stateVector);
      this.sendInParts(update, syncProtocol.messageYjsSyncStep2);
      this.hasAnsweredServer = true;
      this.announcePresence();
      this.requestConfirmation(this.confirmableCount());
    } else if (syncType === syncProtocol.messageYjsSyncStep2 || syncType === syncProtocol.messageYjsUpdate) {
      applyRemoteUpdate(doc, payload, serverOrigin);
      if (syncType === syncProtocol.messageYjsSyncStep2) this.onReply();
    } else {
      throw new Error("unknown sync message");
    }
  }

  private onAwarenessMessage(update: Uint8Array): void {
    awarenessUpdateClients(update);
    awarenessProtocol.applyAwarenessUpdate(this.options.awareness, update, this.options.serverOrigin);
    this.options.onRemoteAwareness(update);
  }

  /** Sends this browser's tabs' presence; the server drops a connection's presence when it closes. */
  private announcePresence(): void {
    const states = this.options.awareness.getStates();
    const clients = this.options.localAwarenessClients().filter((id) => states.has(id));
    if (clients.length > 0) this.send(awarenessMessage(awarenessProtocol.encodeAwarenessUpdate(this.options.awareness, clients)));
  }

  /** The server answered our oldest sync step 1, so it has applied everything we sent before it. */
  private onReply(): void {
    const confirmed = this.awaitingReplies.shift();
    clearTimeout(this.replyTimer);
    this.replyTimer = undefined;
    if (this.awaitingReplies.length > 0) this.startReplyTimer();
    if (confirmed === undefined) return;
    this.confirm(confirmed);
  }

  /**
   * A `saved` count: how many of our sync update messages on this connection the server has stored. It comes from
   * the network, so it is read within `maxCountBytes` and ignored, never an error, unless it is a whole number that
   * grows and doesn't pass what we sent: a count we never earned must not confirm an edit.
   */
  private onSavedMessage(decoder: decoding.Decoder): void {
    const count = readCount(decoder);
    if (count === null || count <= this.savedCount || count > this.updatesSent) return;
    this.savedCount = count;
    this.isCountingSaved = true;
    while (this.awaitingCounts.length > 0 && this.awaitingCounts[0]!.updates <= this.savedCount) {
      this.confirm(this.awaitingCounts.shift()!.editCount);
    }
  }

  private countUpdateSent(): void {
    this.updatesSent = Math.min(Number.MAX_SAFE_INTEGER, this.updatesSent + 1);
  }

  /** The counts are per connection: a new one starts from zero on both sides. */
  private resetCounts(): void {
    this.updatesSent = 0;
    this.savedCount = 0;
    this.isCountingSaved = false;
    this.awaitingCounts = [];
  }

  /**
   * Confirms the edits up to `editCount` once everything sent so far is stored: from the server's count when it
   * sends them, else with a sync step 1 whose step 2 comes back after the same. Without edits to confirm (null,
   * read-only) it is always a step 1, which also proves the server still answers.
   */
  private requestConfirmation(editCount: number | null): void {
    if (editCount === null || !this.isCountingSaved) return this.requestReply(editCount);
    if (this.updatesSent <= this.savedCount) return this.confirm(editCount);
    const last = this.awaitingCounts.at(-1);
    // Requests with nothing sent between them are confirmed by the same count.
    if (last && last.updates === this.updatesSent) last.editCount = Math.max(last.editCount, editCount);
    else this.awaitingCounts.push({ updates: this.updatesSent, editCount });
  }

  /** The server has stored every edit up to `confirmed` (null: the handshake, no edits). */
  private confirm(confirmed: number | null): void {
    // Open once a reply confirms edits; read-only (no edits to confirm), once the server has joined us.
    const isUsable = confirmed !== null || (this.isReadOnlyNow && this.hasAnsweredServer);
    if (this.state === "syncing" && isUsable) {
      this.failedAttempts = 0;
      this.setState("open");
    }
    if (confirmed === null) return;
    this.options.onConfirmed(confirmed);
  }

  private onClose(code: number, reason = ""): void {
    this.socket = null;
    this.clearSessionTimers();
    if (this.isFinal() || this.state === "paused") return;
    const rule = closeRuleOf(code);
    if (rule === "too-large") {
      // The local edits are what makes it too large; resending them gets the same answer.
      this.setState("too-large");
      return;
    }
    if (rule === "rate-limited") {
      this.scheduleRateLimitedRetry(reason);
      return;
    }
    if (rule === "stop") return this.setState("refused");
    if (rule === "read-only") {
      if (this.isReadOnlyNow) return this.setState("refused");
      // The role was lowered: reconnect at once, read-only.
      this.isReadOnlyNow = true;
      void this.connect();
      return;
    }
    if (rule === "refresh-token") {
      // Expired or revoked: refresh the token and retry at once, once. A second 4401 soon after means access is gone.
      const now = Date.now();
      const last = this.lastAuthorizationCloseAt;
      if (this.isRetryingAuthorization || (last !== null && now - last < this.options.authorizationRetryWindowMs)) {
        return this.setState("unauthorized");
      }
      this.lastAuthorizationCloseAt = now;
      this.isRetryingAuthorization = true;
      void this.connect();
      return;
    }
    // The retry with a fresh token never opened: browsers report a refused upgrade (401) only as 1006.
    if (this.isRetryingAuthorization && !this.hasOpened) return this.setState("unauthorized");
    this.isRetryingAuthorization = false;
    this.scheduleRetry();
  }

  /** The edit count a reply may confirm; null while read-only, since edits aren't sent then. */
  private confirmableCount(): number | null {
    return this.isReadOnlyNow ? null : this.options.editCount();
  }

  private requestReply(editCount: number | null): void {
    if (!this.isOpen()) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageType.sync);
    syncProtocol.writeSyncStep1(encoder, this.options.doc);
    this.awaitingReplies.push(editCount);
    this.send(encoding.toUint8Array(encoder));
    if (!this.replyTimer) this.startReplyTimer();
  }

  private startReplyTimer(): void {
    this.replyTimer = setTimeout(() => {
      // No answer: the connection is dead even if the socket hasn't noticed.
      this.replyTimer = undefined;
      this.abandonSocket();
    }, this.options.replyTimeoutMs);
  }

  /** Closes the socket from this side and retries with backoff, ignoring the close event it will fire. */
  private abandonSocket(code?: number, reason?: string): void {
    const socket = this.socket;
    this.generation += 1;
    this.socket = null;
    socket?.close(code, reason);
    this.onClose(1006);
  }

  /**
   * Retries after a rate limit: after the hint in the reason if there is one (at least a second), else after
   * a floor that doubles per rate limit in a row. Either way with jitter, so clients told the same thing
   * don't all come back in the same instant.
   */
  private scheduleRateLimitedRetry(reason: string): void {
    const now = Date.now();
    const strikes = now - this.rateLimit.at > rateLimitMemoryMs ? 1 : this.rateLimit.strikes + 1;
    const hint = retryHintMs(reason);
    let delay: number;
    if (hint !== null) {
      const base = Math.min(Math.max(hint, minRetryHintMs), maxRetryHintMs);
      delay = base + Math.random() * base * 0.2;
    } else {
      const floor = this.options.rateLimitDelayMs;
      const ceiling = Math.min(Math.max(floor, this.options.maxRetryDelayMs), floor * 2 ** (strikes - 1));
      delay = Math.max(floor, ceiling / 2 + Math.random() * (ceiling / 2));
    }
    this.rateLimit = { until: Math.ceil(now + delay), strikes, at: now };
    this.options.onRateLimited?.(this.rateLimit);
    this.setState("waiting");
    this.retryTimer = setTimeout(() => void this.connect(), delay);
  }

  private scheduleRetry(): void {
    this.setState("waiting");
    const ceiling = Math.min(this.options.maxRetryDelayMs, this.options.initialRetryDelayMs * 2 ** this.failedAttempts);
    this.failedAttempts += 1;
    // Half fixed, half random, so many clients don't all reconnect in the same instant after an outage.
    const delay = ceiling / 2 + Math.random() * (ceiling / 2);
    this.retryTimer = setTimeout(() => void this.connect(), delay);
  }

  private send(message: Uint8Array): void {
    if (this.isOpen()) this.socket!.send(message);
  }

  private isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === 1;
  }

  private closeSocket(): void {
    this.generation += 1;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.clearSessionTimers();
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState <= 1) socket.close();
  }

  private clearSessionTimers(): void {
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.replyTimer);
    clearTimeout(this.confirmTimer);
    this.heartbeatTimer = undefined;
    this.replyTimer = undefined;
    this.confirmTimer = undefined;
    this.awaitingReplies = [];
    this.resetCounts();
    this.hasAnsweredServer = false;
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.options.onState(state);
  }
}

/** A varuint of at most `maxCountBytes` bytes with nothing after it, or null for anything else. */
function readCount(decoder: decoding.Decoder): number | null {
  let count = 0;
  let multiplier = 1;
  for (let i = 0; i < maxCountBytes; i++) {
    if (!decoding.hasContent(decoder)) return null;
    const byte = decoding.readUint8(decoder);
    count += (byte & 0x7f) * multiplier;
    if (byte < 0x80) return decoding.hasContent(decoder) ? null : count;
    multiplier *= 128;
  }
  return null;
}

function syncMessage(syncType: number, payload: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  encoding.writeVarUint(encoder, syncType);
  encoding.writeVarUint8Array(encoder, payload);
  return encoding.toUint8Array(encoder);
}

/** Checks a state vector from outside this tab, throwing on anything malformed. */
export function readStateVector(bytes: Uint8Array): Uint8Array {
  const decoder = decoding.createDecoder(bytes);
  for (let count = decoding.readVarUint(decoder); count > 0; count--) {
    decoding.readVarUint(decoder); // client
    decoding.readVarUint(decoder); // clock
  }
  if (decoding.hasContent(decoder)) throw new Error("trailing bytes in state vector");
  return bytes;
}

/**
 * Applies an update from outside this tab. It is fully decoded first (linear in its size),
 * so a malformed one throws before anything is applied.
 */
export function applyRemoteUpdate(doc: Y.Doc, update: Uint8Array, origin: unknown): void {
  if (update.byteLength > maxMessageBytes) throw new Error("update too large");
  Y.decodeUpdate(update);
  Y.applyUpdate(doc, update, origin);
}

/**
 * The client ids a presence update is about. Throws on malformed input, trailing bytes,
 * a state that isn't JSON, or one nested deeper than `maxPresenceDepth`, before anything is applied.
 */
export function awarenessUpdateClients(update: Uint8Array): number[] {
  if (update.byteLength > maxMessageBytes) throw new Error("presence update too large");
  const decoder = decoding.createDecoder(update);
  const ids: number[] = [];
  for (let count = decoding.readVarUint(decoder); count > 0; count--) {
    ids.push(decoding.readVarUint(decoder));
    decoding.readVarUint(decoder); // clock
    const state = decoding.readVarString(decoder);
    if (jsonDepth(state) > maxPresenceDepth) throw new Error("presence state nested too deeply");
    JSON.parse(state);
  }
  if (decoding.hasContent(decoder)) throw new Error("trailing bytes in presence update");
  return ids;
}

/** The deepest bracket nesting in a JSON text, in one pass without recursion. */
function jsonDepth(text: string): number {
  let depth = 0;
  let deepest = 0;
  let isInString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text.charCodeAt(i);
    if (isInString) {
      if (char === 0x5c) i++; // backslash: skip the escaped character
      else if (char === 0x22) isInString = false;
    } else if (char === 0x22) {
      isInString = true;
    } else if (char === 0x5b || char === 0x7b) {
      deepest = Math.max(deepest, ++depth);
    } else if (char === 0x5d || char === 0x7d) {
      depth--;
    }
  }
  return deepest;
}

function awarenessMessage(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.awareness);
  encoding.writeVarUint8Array(encoder, update);
  return encoding.toUint8Array(encoder);
}

async function resolveToken(token: TokenSource | undefined): Promise<string | undefined> {
  return typeof token === "function" ? await token() : token;
}

/**
 * True when the token can ride in a subprotocol: RFC 7230 token characters only, which base64url tokens and
 * JWTs are. Anything else (standard base64's `/` and `=`, spaces, `:`) makes the WebSocket constructor throw.
 */
export function isSendableToken(token: string): boolean {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(token);
}

/** `<base>/collab/<documentId>`. The token is never part of it: it goes in the subprotocol list. */
export function documentUrl(base: string, documentId: string): string {
  return new URL(`collab/${encodeURIComponent(documentId)}`, base.endsWith("/") ? base : `${base}/`).toString();
}

/** An update that changes nothing: the read-only answer to the server's sync step 1. */
const emptyUpdate = Y.encodeStateAsUpdate(new Y.Doc());

/** A `retry-after=<seconds>` hint in a close reason, in ms; null if there is none or it isn't a sane number. */
export function retryHintMs(reason: string): number | null {
  const match = /(?:^|[;\s])retry-after=(\d{1,6}(?:\.\d{1,3})?)(?:$|[;\s])/.exec(reason.slice(0, 123));
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? seconds * 1000 : null;
}
