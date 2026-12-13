// One WebSocket to molat-server for one document, shared by that document's update and presence channels.
import { BackendError, type BackendErrorKind, type ChannelStatus } from "@molat/backend";
import * as Y from "yjs";
import { mergeStateVectors, reachedClocks, type StateVector } from "./cursor.ts";
import { readMessage, syncMessage, syncStep, type AwarenessEntry } from "./wire.ts";

/** The parts of the WebSocket API the adapter uses; the browser's and Node's global WebSocket both fit. */
export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type WebSocketConstructor = new (url: string, protocols: string[]) => WebSocketLike;

/** Close codes molat-server sends, besides the standard ones. */
export const closeCode = {
  tooBig: 1009,
  restarting: 1012,
  malformedMessage: 4400,
  authorizationExpired: 4401,
  readOnly: 4403,
  /** The document would grow past molat-server's size limit. Retrying the same update won't help. */
  documentTooLarge: 4413,
  /** molat-server can't serve the connection now (it can't reach its auth backend): retry later. */
  unavailable: 4503,
  /** This connection or actor went over a rate or connection limit: retry with backoff. */
  rateLimited: 4529,
  /** molat-server couldn't load the document. */
  documentUnavailable: 1011,
} as const;

/** The subprotocol molat-server selects; the token is offered next to it as `molat.token.<token>` and never echoed. */
export const subprotocol = "molat";
const tokenProtocolPrefix = "molat.token.";
/** Characters a subprotocol may hold (an RFC 7230 token), so a token outside them can't be sent this way. */
const subprotocolCharacters = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Presence ids molat-server lets one connection hold; it keeps each until the connection closes. */
export const maxPresenceIdsPerConnection = 4;

const firstRetryMs = 250;
const maxRetryMs = 10_000;
const open = 1;

export interface ConnectionOptions {
  readonly url: string;
  readonly documentId: string;
  readonly token: () => Promise<string>;
  readonly WebSocket: WebSocketConstructor;
  readonly timeoutMs: number;
  /** The read-only flag the host set; when absent, the token's `access` claim decides, if it has one. */
  readonly isReadOnly: boolean | undefined;
  readonly maxUpdateBytes: number;
}

interface Pending {
  /** The updates that arrived since the request was sent and before its answer. */
  readonly updates: Uint8Array[];
  resolve(reply: Uint8Array): void;
  reject(error: BackendError): void;
}

/** What a close code means for the calls waiting on that connection, and for status. */
function errorFor(code: number, reason: string | undefined): BackendError {
  const kind: BackendErrorKind =
    code === closeCode.tooBig || code === closeCode.documentTooLarge
      ? "too-large"
      : code === closeCode.rateLimited
        ? "rate-limited"
        : code === closeCode.authorizationExpired
        ? "unauthorized"
        : code === closeCode.readOnly
          ? "forbidden"
          : code === closeCode.malformedMessage
            ? "invalid"
            : code === closeCode.restarting || code === closeCode.unavailable || code === closeCode.documentUnavailable || code === 1001 || code === 1013
              ? "unavailable"
              : "offline";
  return new BackendError(kind, `molat-server closed the connection (${code}${reason ? ` ${reason}` : ""})`);
}

/**
 * Connects, reconnects with backoff, and matches the server's sync step 2 answers to the step 1 requests that asked
 * for them (the server answers in order). Holds what this client knows of the server's state vector: it is reset on
 * every connect from the server's own step 1, and raised by every answer.
 */
export class Connection {
  status: ChannelStatus = { state: "connecting" };
  /** The server's state vector, as far as this connection has heard. */
  known: StateVector = new Map();
  holders = 0;
  private socket: WebSocketLike | null = null;
  private pending: Pending[] = [];
  /** Settles when the latest step 1 has been answered (or failed): the next one is sent only then. */
  private lastRequest: Promise<void> = Promise.resolve();
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private isClosed = false;
  private isReadOnlyFromServer = false;
  private readonly statusListeners = new Set<(status: ChannelStatus) => void>();
  private readonly updateListeners = new Set<(update: Uint8Array) => void>();
  private readonly awarenessListeners = new Set<(entries: readonly AwarenessEntry[]) => void>();
  private readonly openListeners = new Set<() => void>();
  private readonly presenceIdsInUse = new Set<number>();
  /** Ids a closed presence channel gave back, with the clock it reached, so the next channel carries on from there. */
  private readonly freePresenceIds: { readonly id: number; readonly clock: number }[] = [];

  private readonly options: ConnectionOptions;

  constructor(options: ConnectionOptions) {
    this.options = options;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(options.documentId)) {
      this.isClosed = true;
      this.status = { state: "offline", error: new BackendError("invalid", "molat-server document ids are 1 to 128 of A-Z, a-z, 0-9, _ and -") };
      return;
    }
    void this.connect();
  }

  get isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === open && this.status.state === "online";
  }

  get isReadOnly(): boolean {
    return this.status.isReadOnly === true;
  }

  onStatus(listener: (status: ChannelStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => void this.statusListeners.delete(listener);
  }

  onUpdate(listener: (update: Uint8Array) => void): () => void {
    this.updateListeners.add(listener);
    return () => void this.updateListeners.delete(listener);
  }

  onAwareness(listener: (entries: readonly AwarenessEntry[]) => void): () => void {
    this.awarenessListeners.add(listener);
    return () => void this.awarenessListeners.delete(listener);
  }

  /** Called on every (re)connect, once the socket is open. */
  onOpen(listener: () => void): () => void {
    this.openListeners.add(listener);
    return () => void this.openListeners.delete(listener);
  }

  /** Resolves once connected; rejects with the status error, or `offline` after the timeout. */
  whenOpen(): Promise<void> {
    if (this.isOpen) return Promise.resolve();
    if (this.isClosed) return Promise.reject(this.status.error ?? new BackendError("offline", "the channel is closed"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        stop();
        reject(this.status.error ?? new BackendError("offline", `molat-server didn't answer within ${this.options.timeoutMs} ms`));
      }, this.options.timeoutMs);
      const stop = this.onStatus((status) => {
        if (status.state === "online") {
          clearTimeout(timer);
          stop();
          resolve();
        } else if (status.state === "closed" || (status.error && status.error.kind === "invalid")) {
          clearTimeout(timer);
          stop();
          reject(status.error ?? new BackendError("offline", "the channel is closed"));
        }
      });
    });
  }

  /** Sends one raw message. The caller made sure the connection is open. */
  send(message: Uint8Array): void {
    if (!this.socket || this.socket.readyState !== open) throw new BackendError("offline", "not connected to molat-server");
    this.socket.send(message);
  }

  /**
   * Sends sync step 1 with `stateVector` and resolves with the server's answer: everything it has beyond it. A step 1
   * is sent only after the one before it was answered: the server answers a step 1 that a newer one replaced with an
   * empty step 2, which would pass for the full answer.
   */
  request(stateVector: StateVector): Promise<Uint8Array> {
    const answer = this.lastRequest.then(() => this.sendRequest(stateVector));
    this.lastRequest = answer.then(
      () => undefined,
      () => undefined,
    );
    return answer;
  }

  private sendRequest(stateVector: StateVector): Promise<Uint8Array> {
    const message = syncMessage(syncStep.stateVector, Y.encodeStateVector(stateVector));
    return new Promise((resolve, reject) => {
      let isDone = false;
      // The server always answers; one that doesn't is dropped, so the answers that follow stay matched.
      const timer = setTimeout(() => {
        if (isDone) return;
        reject(new BackendError("offline", `molat-server didn't answer within ${this.options.timeoutMs} ms`));
        this.socket?.close(4000, "no answer");
      }, this.options.timeoutMs);
      const finish = () => {
        isDone = true;
        clearTimeout(timer);
      };
      try {
        this.send(message);
      } catch (error) {
        finish();
        return reject(error);
      }
      this.pending.push({
        updates: [],
        resolve: (reply) => {
          finish();
          resolve(reply);
        },
        reject: (error) => {
          finish();
          reject(error);
        },
      });
    });
  }

  /**
   * A presence id for a new presence channel: a freed one first, since the server keeps every id this connection
   * used. Null when the channels open on this document already hold as many as the server allows.
   */
  takePresenceId(): { readonly id: number; readonly clock: number } | null {
    const reused = this.freePresenceIds.shift();
    const taken = reused ?? (this.presenceIdsInUse.size < maxPresenceIdsPerConnection ? { id: randomPresenceId(), clock: 0 } : null);
    if (taken) this.presenceIdsInUse.add(taken.id);
    return taken;
  }

  /** Gives back a closed presence channel's id and the clock it reached. */
  returnPresenceId(id: number, clock: number): void {
    if (this.presenceIdsInUse.delete(id)) this.freePresenceIds.push({ id, clock });
  }

  /** Called when a channel lets go; the last one closes the socket. */
  release(): void {
    this.holders -= 1;
    if (this.holders > 0) return;
    this.isClosed = true;
    clearTimeout(this.retryTimer);
    const socket = this.socket;
    this.socket = null;
    this.failPending(new BackendError("offline", "the channel is closed"));
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      socket.close(1000, "closed");
    }
    this.setStatus({ state: "closed" });
  }

  private async connect(): Promise<void> {
    if (this.isClosed) return;
    let token: string;
    try {
      token = await this.options.token();
    } catch (cause) {
      return this.dropped(new BackendError("unauthorized", "identity.token() failed", { cause }));
    }
    if (this.isClosed) return;
    if (typeof token !== "string" || !subprotocolCharacters.test(token)) {
      return this.dropped(new BackendError("unauthorized", "the token has characters a WebSocket subprotocol can't carry"));
    }
    const url = `${this.options.url}/collab/${this.options.documentId}`;
    let socket: WebSocketLike;
    try {
      socket = new this.options.WebSocket(url, [subprotocol, tokenProtocolPrefix + token]);
    } catch (cause) {
      return this.dropped(new BackendError("offline", "couldn't open a WebSocket", { cause }));
    }
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    const access = accessFromToken(token);
    const isReadOnly = this.options.isReadOnly ?? (access !== undefined && access !== "edit");
    socket.onopen = () => {
      this.known = new Map();
      this.setStatus({
        state: "online",
        limits: { maxUpdateBytes: this.options.maxUpdateBytes },
        ...(isReadOnly || this.isReadOnlyFromServer ? { isReadOnly: true } : {}),
      });
      for (const listener of this.openListeners) listener();
    };
    socket.onmessage = (event) => this.receive(event.data);
    socket.onerror = () => {};
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (event.code === closeCode.readOnly) this.isReadOnlyFromServer = true;
      this.dropped(errorFor(event.code, event.reason));
    };
  }

  private receive(data: unknown): void {
    let message;
    try {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
      if (!bytes) return;
      message = readMessage(bytes);
    } catch {
      this.socket?.close(4400, "malformed message from the server");
      return;
    }
    if (!message) return;
    if (message.kind === "awareness") {
      for (const listener of this.awarenessListeners) listener(message.entries);
      return;
    }
    if (message.step === syncStep.stateVector) {
      // The server's own step 1, sent on join: its state vector. No answer: this client holds no document.
      try {
        this.known = mergeStateVectors(this.known, Y.decodeStateVector(message.payload));
        // The room loaded and joined, so this connection is healthy: the next drop retries from the shortest delay.
        // (Resetting on open would retry every few hundred ms a server that accepts and then closes.)
        this.attempt = 0;
      } catch {
        this.socket?.close(4400, "malformed message from the server");
      }
      return;
    }
    if (message.step === syncStep.missing) {
      const answered = this.pending.shift();
      // The updates the server sent before its step 2 are part of the answer: it may be a kept state plus the
      // updates since. Merged in, they also cover live updates that arrived meanwhile, which only makes it fuller.
      answered?.resolve(answered.updates.length === 0 ? message.payload : Y.mergeUpdates([...answered.updates, message.payload]));
      return;
    }
    if (message.step === syncStep.update) {
      this.pending[0]?.updates.push(message.payload);
      for (const listener of this.updateListeners) listener(message.payload);
    }
  }

  /** Learns how far the server is, from one of its answers. An answer that isn't a Yjs update is refused with `invalid`. */
  learn(reply: Uint8Array, from: StateVector): StateVector {
    let reached: StateVector;
    try {
      reached = reachedClocks(reply, from);
    } catch (cause) {
      this.socket?.close(4400, "malformed message from the server");
      throw new BackendError("invalid", "molat-server answered with something that isn't a Yjs update", { cause });
    }
    this.known = mergeStateVectors(this.known, reached);
    return reached;
  }

  private dropped(error: BackendError): void {
    this.failPending(error);
    if (this.isClosed) return;
    // Too large is never shown as offline: offline would make the editor send the same update again.
    const state = error.kind === "too-large" ? "connecting" : "offline";
    this.setStatus({ state, error, ...(this.isReadOnly || this.isReadOnlyFromServer ? { isReadOnly: true } : {}) });
    const delay = Math.min(firstRetryMs * 2 ** this.attempt, maxRetryMs) * (0.5 + Math.random() / 2);
    this.attempt += 1;
    this.retryTimer = setTimeout(() => void this.connect(), delay);
  }

  private failPending(error: BackendError): void {
    const pending = this.pending;
    this.pending = [];
    for (const { reject } of pending) reject(error);
  }

  private setStatus(status: ChannelStatus): void {
    this.status = status;
    for (const listener of [...this.statusListeners]) listener(status);
  }
}

function randomPresenceId(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]!;
}

/** The `access` claim of a JWT-shaped token, read only to show read-only mode early. The server still decides. */
function accessFromToken(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[1]!.length > 16 * 1024) return undefined;
  try {
    const claims = JSON.parse(atob(parts[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as unknown;
    if (typeof claims !== "object" || claims === null) return undefined;
    const access = (claims as { access?: unknown }).access;
    return typeof access === "string" ? access : undefined;
  } catch {
    return undefined;
  }
}
