/** A WebSocket constructor: the browser's, Node's global one, or any compatible class. */
export type WebSocketConstructor = new (url: string, protocols?: string | string[]) => WebSocket;

/**
 * The host APIs the provider uses. Every one is optional at runtime: a missing API is `null`
 * and the provider falls back (no persistence, one connection per tab, no network events).
 */
export interface Platform {
  indexedDB: IDBFactory | null;
  WebSocket: WebSocketConstructor | null;
  BroadcastChannel: typeof BroadcastChannel | null;
  /** Web Locks, used to elect the tab that owns the connection. */
  locks: LockManager | null;
  /** Where `online` and `offline` events fire (the window in a browser). */
  network: EventTarget | null;
  /** Where `visibilitychange` fires (the document in a browser). */
  page: (EventTarget & { readonly visibilityState?: string }) | null;
  /** False only when the host is sure there is no network. */
  isOnline(): boolean;
}

/** The platform from `globalThis`, with each API feature-checked. */
export function detectPlatform(): Platform {
  const host = globalThis as typeof globalThis & { window?: EventTarget; document?: Platform["page"] };
  const navigator = typeof host.navigator === "object" ? host.navigator : undefined;
  return {
    indexedDB: typeof host.indexedDB === "object" ? host.indexedDB : null,
    WebSocket: typeof host.WebSocket === "function" ? host.WebSocket : null,
    BroadcastChannel: typeof host.BroadcastChannel === "function" ? host.BroadcastChannel : null,
    locks: navigator && typeof navigator.locks?.request === "function" ? navigator.locks : null,
    network: typeof host.window?.addEventListener === "function" ? host.window : null,
    page: typeof host.document?.addEventListener === "function" ? host.document : null,
    isOnline: () => navigator?.onLine !== false,
  };
}

/** Asks the browser to keep this origin's storage under pressure. Resolves false when it can't or won't. */
export async function requestPersistentStorage(): Promise<boolean> {
  const storage = typeof navigator === "object" ? navigator.storage : undefined;
  if (typeof storage?.persist !== "function") return false;
  try {
    if (typeof storage.persisted === "function" && (await storage.persisted())) return true;
    return await storage.persist();
  } catch {
    return false;
  }
}
