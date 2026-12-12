/**
 * Messages between a deck on the audience screen (`<molat-presentation presenter-channel>`) and a
 * presenter window (`<molat-presenter channel>`) on the same origin. Both sides read the same
 * document; only the position in the deck travels, by slide id.
 */
export type PresenterMessage =
  /** Deck → presenter: where the deck is. Sent on every slide change, on open and close, and in answer to `hello`. */
  | {
      readonly type: "slide";
      readonly id: string | null;
      readonly index: number;
      readonly isOpen: boolean;
      /** In answer to a `go` the deck couldn't follow: that `go`'s id. */
      readonly declined?: string;
    }
  /** Presenter → deck: tell me where you are. */
  | { readonly type: "hello" }
  /** Presenter → deck: show the slide with this id. */
  | { readonly type: "go"; readonly id: string };

const VERSION = 1;
const MAX_ID_LENGTH = 512;
const MAX_INDEX = 1_000_000;

/** The BroadcastChannel name for a deck named `name`. */
export function presenterChannelName(name: string): string {
  return `molat-presentation:${name}`;
}

/** Wraps a message for posting. */
export function encodePresenterMessage(message: PresenterMessage): Record<string, unknown> {
  return { v: VERSION, ...message };
}

/**
 * Reads a posted message. Anything on the page's origin can post to the channel, so the shape is
 * checked field by field and anything else is dropped (null).
 */
export function readPresenterMessage(data: unknown): PresenterMessage | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  // Only the message's own fields count, never ones inherited through its prototype.
  const message: Record<string, unknown> = Object.create(null);
  for (const key of ["v", "type", "id", "index", "isOpen", "declined"]) {
    if (Object.hasOwn(data, key)) message[key] = (data as Record<string, unknown>)[key];
  }
  if (message.v !== VERSION) return null;
  switch (message.type) {
    case "hello":
      return { type: "hello" };
    case "go":
      return isId(message.id) ? { type: "go", id: message.id } : null;
    case "slide": {
      const { id, index, isOpen, declined } = message;
      if (!(id === null || isId(id))) return null;
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > MAX_INDEX) return null;
      if (typeof isOpen !== "boolean") return null;
      if (declined === undefined) return { type: "slide", id, index, isOpen };
      return isId(declined) ? { type: "slide", id, index, isOpen, declined } : null;
    }
    default:
      return null;
  }
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

/** A channel that reads and writes presenter messages; does nothing where BroadcastChannel is missing. */
export class PresenterChannel {
  readonly #channel: BroadcastChannel | null;

  constructor(name: string, onMessage: (message: PresenterMessage) => void) {
    this.#channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(presenterChannelName(name));
    if (this.#channel) {
      this.#channel.onmessage = (event: MessageEvent) => {
        const message = readPresenterMessage(event.data);
        if (message) onMessage(message);
      };
    }
  }

  post(message: PresenterMessage): void {
    this.#channel?.postMessage(encodePresenterMessage(message));
  }

  close(): void {
    if (!this.#channel) return;
    this.#channel.onmessage = null;
    this.#channel.close();
  }
}
