// UpdateChannel and PresenceChannel over REST plus Server-Sent Events. This part ships to the browser;
// src/server.ts is one backend it can talk to.
//
// - Live updates and presence lists arrive on an event stream per channel: GET /documents/:id/events?topic=...
// - send is POST /documents/:id/updates with the raw bytes; it resolves once the server has committed them.
// - loadSince is GET /documents/:id/updates?since=<cursor>; compact is POST /documents/:id/compact.
// - presence is POST /documents/:id/presence with the peer id the stream's hello gave.
import {
  BackendError,
  isBackendError,
  maxPresenceStateBytes,
  presenceTiming,
  type ChannelStatus,
  type Identity,
  type PresenceChannel,
  type PresencePeer,
  type PresenceState,
  type Unsubscribe,
  type UpdateChannel,
  type UpdatesSince,
} from "@molat/backend";
import { readEvents, type ServerEvent } from "./event-stream.ts";

/** Time for the presence republish timer, injected so tests can move it forward. */
export interface Clock {
  every(ms: number, task: () => void): () => void;
}

export interface SseBackendOptions {
  /** For example `https://api.example.com`. */
  readonly baseUrl: string;
  /** Supplies the bearer token. It is asked again once after a 401, so it can refresh. */
  readonly identity?: Pick<Identity, "token">;
  /** Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
  /** Defaults to timers. */
  readonly clock?: Clock;
}

const systemClock: Clock = {
  every(ms, task) {
    const timer = setInterval(task, ms);
    (timer as { unref?: () => void }).unref?.();
    return () => clearInterval(timer);
  },
};

interface Hello {
  readonly peerId: string;
  readonly isReadOnly: boolean;
  readonly maxUpdateBytes: number;
}

/** HTTP for one document: the token, one retry after a 401, and statuses as BackendErrors. */
class DocumentHttp {
  readonly #options: SseBackendOptions;
  readonly #base: string;
  /** Aborted by close, so every pending request settles. */
  readonly #closing = new AbortController();

  constructor(options: SseBackendOptions, documentId: string) {
    this.#options = options;
    this.#base = `${options.baseUrl.replace(/\/+$/, "")}/documents/${encodeURIComponent(documentId)}`;
  }

  get isClosed(): boolean {
    return this.#closing.signal.aborted;
  }

  close(): void {
    this.#closing.abort();
  }

  /** The response to `path`, or the BackendError for its status. */
  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const fetchFrom = this.#options.fetch ?? fetch;
    let isTokenRefreshed = false;
    let isRetriedAfterDrop = false;
    for (;;) {
      if (this.isClosed) throw closedError();
      const headers = new Headers(init.headers);
      const token = await this.#options.identity?.token?.();
      if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
      let response: Response;
      try {
        response = await fetchFrom(`${this.#base}${path}`, { ...init, headers, signal: this.#closing.signal });
      } catch (error) {
        if (this.isClosed) throw closedError();
        // A pooled keep-alive connection the server has since closed fails at once: try once more on a new one.
        // Safe for every call here: a repeated send stores a duplicate, which is harmless.
        if (!isRetriedAfterDrop) {
          isRetriedAfterDrop = true;
          continue;
        }
        throw new BackendError("offline", "the backend can't be reached", { cause: error });
      }
      if (response.ok) return response;
      await response.body?.cancel();
      // One retry with a fresh token, as Identity.token() promises.
      if (response.status === 401 && !isTokenRefreshed && this.#options.identity?.token) {
        isTokenRefreshed = true;
        continue;
      }
      throw errorFor(response);
    }
  }

  async json(path: string, init?: RequestInit): Promise<unknown> {
    const response = await this.request(path, init);
    try {
      return await response.json();
    } catch (error) {
      throw this.isClosed ? closedError() : new BackendError("invalid", "the backend answered with a body that isn't JSON", { cause: error });
    }
  }
}

/**
 * One event stream for a channel: connects, hands events on, and reconnects with growing, jittered delays after a
 * drop or an `offline` / `unavailable` / `rate-limited` answer. Other refusals stop it, with the error.
 */
class EventConnection {
  #attempt = 0;
  #isStopped = false;

  constructor(
    private readonly http: DocumentHttp,
    private readonly topic: "updates" | "presence",
    private readonly handlers: {
      hello(hello: Hello): void;
      event(event: ServerEvent): void;
      down(error: BackendError, willRetry: boolean): void;
    },
  ) {
    void this.#run();
  }

  /** Stops reconnecting, without closing the HTTP side. For a channel that disappears the way a crashed tab does. */
  stop(): void {
    this.#isStopped = true;
  }

  async #run(): Promise<void> {
    while (!this.http.isClosed && !this.#isStopped) {
      let error: BackendError;
      try {
        const response = await this.http.request(`/events?topic=${this.topic}`, { headers: { accept: "text/event-stream" } });
        await readEvents(response.body!, (event) => this.#receive(event), maxEventChars);
        error = new BackendError("offline", "the event stream ended");
      } catch (caught) {
        error = isBackendError(caught) ? caught : new BackendError("offline", "the event stream failed", { cause: caught });
      }
      if (this.http.isClosed || this.#isStopped) return;
      const willRetry = error.kind === "offline" || error.kind === "unavailable" || error.kind === "rate-limited";
      this.handlers.down(error, willRetry);
      if (!willRetry) return;
      const delay = Math.max(error.retryAfterMs ?? 0, Math.min(5000, 100 * 2 ** this.#attempt++) * (0.5 + Math.random() / 2));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  #receive(event: ServerEvent): void {
    if (this.http.isClosed || this.#isStopped) return;
    if (event.event !== "hello") return this.handlers.event(event);
    const hello = parseJson(event.data) as Partial<Hello> | undefined;
    if (typeof hello?.peerId !== "string" || typeof hello.isReadOnly !== "boolean" || typeof hello.maxUpdateBytes !== "number") return;
    this.#attempt = 0;
    this.handlers.hello(hello as Hello);
  }
}

/** The largest event the client buffers: a 512 KiB update as base64, with room to spare. */
const maxEventChars = 2 * 1024 * 1024;

export function createSseUpdateChannel(documentId: string, options: SseBackendOptions): UpdateChannel {
  return new SseUpdateChannel(documentId, options);
}

class SseUpdateChannel implements UpdateChannel {
  #status: ChannelStatus = { state: "connecting" };
  readonly #statusListeners = new Set<(status: ChannelStatus) => void>();
  readonly #subscribers = new Set<(updates: readonly Uint8Array[]) => void>();
  readonly #http: DocumentHttp;
  #maxUpdateBytes: number | undefined;

  constructor(documentId: string, options: SseBackendOptions) {
    this.#http = new DocumentHttp(options, documentId);
    new EventConnection(this.#http, "updates", {
      hello: (hello) => {
        this.#maxUpdateBytes = hello.maxUpdateBytes;
        this.#setStatus({ state: "online", isReadOnly: hello.isReadOnly, limits: { maxUpdateBytes: hello.maxUpdateBytes } });
      },
      event: (event) => {
        if (event.event !== "update") return;
        const update = fromBase64(event.data);
        if (update) for (const listener of this.#subscribers) listener([update]);
      },
      down: (error) => this.#setStatus({ state: "offline", error }),
    });
  }

  get status(): ChannelStatus {
    return this.#status;
  }

  onStatus(listener: (status: ChannelStatus) => void): Unsubscribe {
    this.#statusListeners.add(listener);
    return () => void this.#statusListeners.delete(listener);
  }

  async send(update: Uint8Array): Promise<void> {
    if (this.#maxUpdateBytes !== undefined && update.byteLength > this.#maxUpdateBytes) {
      throw new BackendError("too-large", "update over the backend's limit");
    }
    const response = await this.#http.request("/updates", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: update as Uint8Array<ArrayBuffer>,
    });
    await response.body?.cancel();
  }

  subscribe(listener: (updates: readonly Uint8Array[]) => void): Unsubscribe {
    this.#subscribers.add(listener);
    return () => void this.#subscribers.delete(listener);
  }

  async loadSince(cursor: string | null): Promise<UpdatesSince> {
    const body = (await this.#http.json(cursor === null ? "/updates" : `/updates?since=${encodeURIComponent(cursor)}`)) as { updates?: unknown; cursor?: unknown };
    if (!Array.isArray(body.updates) || typeof body.cursor !== "string") throw new BackendError("invalid", "the backend answered loadSince without updates and a cursor");
    const updates = body.updates.map((update) => (typeof update === "string" ? fromBase64(update) : undefined));
    if (updates.some((update) => update === undefined)) throw new BackendError("invalid", "the backend answered loadSince with an update that isn't base64");
    return { updates: updates as Uint8Array[], cursor: body.cursor };
  }

  async compact(merged: Uint8Array, upTo: string): Promise<void> {
    const response = await this.#http.request("/compact", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ merged: toBase64(merged), upTo }),
    });
    await response.body?.cancel();
  }

  close(): void {
    if (this.#http.isClosed) return;
    this.#http.close();
    this.#setStatus({ state: "closed" });
  }

  #setStatus(status: ChannelStatus): void {
    if (this.#status.state === "closed") return;
    this.#status = status;
    for (const listener of this.#statusListeners) listener(status);
  }
}

export function createSsePresenceChannel(documentId: string, options: SseBackendOptions): SsePresenceChannel {
  return new SsePresenceChannel(documentId, options);
}

export class SsePresenceChannel implements PresenceChannel {
  readonly #http: DocumentHttp;
  readonly #connection: EventConnection;
  readonly #listeners = new Set<(peers: readonly PresencePeer[]) => void>();
  readonly #stopRepublish: () => void;
  #peers: readonly PresencePeer[] | undefined;
  /** This client's peer id on the current stream, once its hello arrived. */
  #peerId: string | undefined;
  #whenConnected: Promise<string>;
  #connected!: (peerId: string) => void;
  #refused!: (error: BackendError) => void;
  #latest: PresenceState | null = null;
  /** Numbers each publish, so the server never lets a late request replace a newer state. */
  #sequence = 0;

  constructor(documentId: string, options: SseBackendOptions) {
    this.#http = new DocumentHttp(options, documentId);
    this.#whenConnected = this.#nextConnection();
    this.#connection = new EventConnection(this.#http, "presence", {
      hello: ({ peerId }) => {
        const isReconnect = this.#peerId !== undefined;
        this.#peerId = peerId;
        this.#connected(peerId);
        // The server made a new peer for the new stream: share the latest state there.
        if (isReconnect && this.#latest !== null) void this.#post(this.#latest).catch(() => {});
      },
      event: (event) => {
        if (event.event !== "peers") return;
        const peers = peersFrom(parseJson(event.data), this.#peerId);
        if (!peers) return;
        this.#peers = peers;
        for (const listener of this.#listeners) listener(peers);
      },
      down: (error, willRetry) => {
        this.#peerId = undefined;
        if (willRetry) this.#whenConnected = this.#nextConnection();
        else this.#refused(error);
      },
    });
    this.#stopRepublish = (options.clock ?? systemClock).every(presenceTiming.republishMs, () => {
      if (this.#latest !== null && this.#peerId !== undefined) void this.#post(this.#latest).catch(() => {});
    });
  }

  async publish(state: PresenceState | null): Promise<void> {
    if (this.#http.isClosed) throw closedError();
    if (state !== null && new TextEncoder().encode(JSON.stringify(state)).byteLength > maxPresenceStateBytes) {
      throw new BackendError("too-large", "presence state over the cap");
    }
    this.#latest = state;
    await this.#post(state);
  }

  subscribe(listener: (peers: readonly PresencePeer[]) => void): Unsubscribe {
    this.#listeners.add(listener);
    if (this.#peers) listener(this.#peers);
    return () => void this.#listeners.delete(listener);
  }

  /** Closing the stream is the leave: the server removes the peer when its stream ends. */
  close(): void {
    this.#stopRepublish();
    this.#http.close();
  }

  /** For tests: stops the way a crashed tab does, with no leave and no more republishing. The server drops it once stale. */
  disappear(): void {
    this.#stopRepublish();
    this.#connection.stop();
    this.#listeners.clear();
  }

  async #post(state: PresenceState | null): Promise<void> {
    const sequence = ++this.#sequence;
    const peerId = await this.#whenConnected;
    const response = await this.#http.request("/presence", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ peerId, sequence, state }),
    });
    await response.body?.cancel();
  }

  #nextConnection(): Promise<string> {
    const next = new Promise<string>((resolve, reject) => {
      this.#connected = resolve;
      this.#refused = reject;
    });
    next.catch(() => {});
    return next;
  }
}

/** The other peers in a `peers` event, or undefined when it isn't a list of peers. Fields are checked, not trusted. */
function peersFrom(value: unknown, ownPeerId: string | undefined): PresencePeer[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const peers: PresencePeer[] = [];
  for (const candidate of value as Record<string, unknown>[]) {
    const actor = candidate?.actor as { kind?: unknown; id?: unknown } | undefined;
    const isPeer =
      typeof candidate?.peerId === "string" &&
      typeof actor?.id === "string" &&
      (actor.kind === "user" || actor.kind === "agent" || actor.kind === "system") &&
      typeof candidate.state === "object" &&
      candidate.state !== null &&
      typeof candidate.updatedAt === "number";
    if (!isPeer || candidate.peerId === ownPeerId) continue;
    peers.push({
      peerId: candidate.peerId as string,
      actor: { kind: actor.kind, id: actor.id } as PresencePeer["actor"],
      isVerified: candidate.isVerified === true,
      ...(typeof candidate.displayName === "string" ? { displayName: candidate.displayName } : {}),
      state: candidate.state as PresenceState,
      updatedAt: candidate.updatedAt as number,
    });
  }
  return peers;
}

/** The BackendError an HTTP error status stands for. */
export function errorFor(response: Pick<Response, "status" | "headers">): BackendError {
  const { status } = response;
  const message = `the backend answered ${status}`;
  if (status === 400) return new BackendError("invalid", message);
  if (status === 401) return new BackendError("unauthorized", message);
  if (status === 403) return new BackendError("forbidden", message);
  if (status === 404) return new BackendError("not-found", message);
  if (status === 409 || status === 412) return new BackendError("conflict", message);
  if (status === 413) return new BackendError("too-large", message);
  const header = response.headers.get("retry-after")?.trim() ?? "";
  const hint = /^\d{1,6}$/.test(header) ? { retryAfterMs: Number(header) * 1000 } : {};
  if (status === 429) return new BackendError("rate-limited", message, hint);
  if (status >= 500) return new BackendError("unavailable", message, hint);
  return new BackendError("invalid", message);
}

function closedError(): BackendError {
  return new BackendError("offline", "the channel is closed");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array | undefined {
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return undefined;
  }
}
