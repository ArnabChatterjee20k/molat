// A BroadcastChannel for tests: same-name channels in this window hear each other, never themselves,
// and messages arrive in a microtask, structured-cloned, as in browsers.
const open = new Set<StubChannel>();

export class StubChannel {
  onmessage: ((event: MessageEvent) => void) | null = null;
  readonly name: string;
  #closed = false;

  constructor(name: string) {
    this.name = name;
    open.add(this);
  }

  postMessage(data: unknown): void {
    if (this.#closed) throw new Error("InvalidStateError: channel is closed");
    const copy = structuredClone(data);
    for (const channel of open) {
      if (channel === this || channel.name !== this.name) continue;
      queueMicrotask(() => channel.onmessage?.(new MessageEvent("message", { data: copy })));
    }
  }

  close(): void {
    this.#closed = true;
    open.delete(this);
  }
}

/** Replaces the global BroadcastChannel; returns a function that puts the original back. */
export function installStubChannel(): () => void {
  const original = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = StubChannel as unknown as typeof BroadcastChannel;
  return () => {
    for (const channel of [...open]) channel.close();
    globalThis.BroadcastChannel = original;
  };
}

/** Posts `data` on channel `name` as some other window on the same origin would. */
export function postFromElsewhere(name: string, data: unknown): void {
  const channel = new StubChannel(name);
  channel.postMessage(data);
  channel.close();
}
