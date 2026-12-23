import "@ui-sdk/web/tooltip";
import { adoptEarlyProperties, define, setMarkup, uniqueId } from "./editor-element.ts";
import { connectTooltip } from "./formatting.ts";
import { icons } from "./icons.ts";

// On the server there is no HTMLElement; the class still loads and nothing registers.
const ElementBase = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

export type SyncStatusValue = "offline" | "connecting" | "syncing" | "synced" | "error";

export type SyncStatusErrorCode =
  | "read-only"
  | "unauthorized"
  | "invalid-token"
  | "no-access"
  | "not-found"
  | "refused"
  | "document-too-large"
  | "local-copy-unreadable"
  | "local-copy-cleared"
  | "storage-full"
  | "storage-unavailable";

/** The part of `OfflineProvider` (`@molat/offline`) this element reads, so any provider with these members works. */
export interface SyncStatusSource {
  readonly status: SyncStatusValue;
  readonly pendingChanges: number;
  readonly lastSyncedAt: number | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  onChange(listener: () => void): () => void;
}

interface Parts {
  badge: HTMLElement;
  icon: HTMLElement;
  label: HTMLElement;
  detail: HTMLElement;
}

/** How often "Synced 2 min ago" is rewritten while the element is in the page. */
const REFRESH_MS = 30_000;

const labels: Record<SyncStatusValue, string> = {
  offline: "Offline",
  connecting: "Syncing",
  syncing: "Syncing",
  synced: "Synced",
  error: "Error",
};

const statusIcons: Record<SyncStatusValue, string> = {
  offline: icons.offline,
  connecting: icons.syncing,
  syncing: icons.syncing,
  synced: icons.check,
  error: icons.error,
};

const errorDetails = new Map<string, string>([
  ["read-only", "Read only, the server does not accept your edits"],
  ["unauthorized", "Signed out, sign in again to sync"],
  ["invalid-token", "Can't connect, the access token is not valid"],
  ["no-access", "You don't have access to this document"],
  ["not-found", "This document no longer exists"],
  ["refused", "The server refused this device"],
  ["document-too-large", "Too large to sync, changes are kept on this device"],
  ["local-copy-unreadable", "The copy saved on this device can't be read"],
  ["local-copy-cleared", "The copy saved on this device was cleared, changes are no longer kept here"],
  ["storage-full", "Storage full"],
  ["storage-unavailable", "Storage unavailable, changes are not kept after a reload"],
]);

function changeCount(count: number): string {
  return count === 1 ? "1 change" : `${count} changes`;
}

/** The most characters of a provider's own error message the tooltip shows. */
const MAX_MESSAGE_LENGTH = 200;

/** A message from outside, trimmed and cut to `MAX_MESSAGE_LENGTH` (ellipsis included) without splitting a surrogate pair. */
function shortMessage(message: string): string {
  const trimmed = typeof message === "string" ? message.trim() : "";
  if (trimmed === "") return "Sync error";
  if (trimmed.length <= MAX_MESSAGE_LENGTH) return trimmed;
  let end = MAX_MESSAGE_LENGTH - 1;
  const last = trimmed.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${trimmed.slice(0, end).trimEnd()}…`;
}

/** "just now", "2 min ago", "3 h ago", "4 d ago". */
export function ago(elapsedMs: number): string {
  const minutes = Math.floor(Math.max(0, elapsedMs) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/** The sentence the badge's tooltip shows. */
export function syncDetail(source: SyncStatusSource, now: number): string {
  const { status, pendingChanges, lastSyncedAt, error } = source;
  switch (status) {
    case "offline":
      return pendingChanges > 0 ? `Offline, ${changeCount(pendingChanges)} saved on this device` : "Offline, changes are saved on this device";
    case "connecting":
      return "Connecting";
    case "syncing":
      return pendingChanges > 0 ? `Syncing, ${changeCount(pendingChanges)} left to send` : "Syncing";
    case "synced":
      return lastSyncedAt === null ? "Synced" : lastSyncedAt > now ? "Synced just now" : `Synced ${ago(now - lastSyncedAt)}`;
    case "error":
      return error ? (errorDetails.get(error.code) ?? shortMessage(error.message)) : "Sync error";
  }
}

/**
 * `<molat-sync-status>`: a small badge (icon and label: Offline, Syncing, Synced or Error) for an
 * `OfflineProvider`. Set its `provider`; hovering or focusing the badge shows the detail, such as
 * "Offline, 3 changes saved on this device" or "Synced 2 min ago". It follows the provider while it
 * is in the page and renders nothing without one.
 */
export class MolatSyncStatus extends ElementBase {
  #provider: SyncStatusSource | null = null;
  #unsubscribe: (() => void) | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #parts: Parts | null = null;

  get provider(): SyncStatusSource | null {
    return this.#provider;
  }

  set provider(provider: SyncStatusSource | null) {
    if (provider === this.#provider) return;
    this.#stop();
    this.#provider = provider;
    if (!provider) this.#render();
    else if (this.isConnected) this.#start();
  }

  /** The badge's short label, or "" with no provider. */
  get label(): string {
    return this.#parts?.label.textContent ?? "";
  }

  /** The sentence the tooltip shows, or "" with no provider. */
  get detail(): string {
    return this.#parts?.detail.textContent ?? "";
  }

  connectedCallback(): void {
    adoptEarlyProperties(this, ["provider"]);
    this.#start();
  }

  disconnectedCallback(): void {
    this.#stop();
  }

  #start(): void {
    const provider = this.#provider;
    if (!provider || this.#unsubscribe) return;
    this.#unsubscribe = provider.onChange(() => this.#render());
    this.#timer = setInterval(() => this.#render(), REFRESH_MS);
    this.#render();
  }

  #stop(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  #render(): void {
    const provider = this.#provider;
    if (!provider) {
      this.#parts = null;
      this.replaceChildren();
      return;
    }
    const parts = (this.#parts ??= this.#build());
    const { status } = provider;
    parts.badge.dataset.status = status;
    if (status === "error") parts.badge.dataset.code = provider.error?.code ?? "";
    else delete parts.badge.dataset.code;
    const label = labels[status];
    if (parts.label.textContent !== label) parts.label.textContent = label;
    const detail = syncDetail(provider, Date.now());
    if (parts.detail.textContent !== detail) parts.detail.textContent = detail;
    if (parts.icon.dataset.status !== status) {
      parts.icon.dataset.status = status;
      parts.icon.innerHTML = statusIcons[status];
    }
  }

  #build(): Parts {
    const tooltipId = uniqueId("molat-sync-tip");
    setMarkup(
      this,
      `<ui-tooltip id="${tooltipId}" class="molat-tooltip">
        <ui-tooltip-trigger><button type="button" class="molat-sync-badge"><span class="molat-sync-icon"></span><span class="molat-sync-label"></span></button></ui-tooltip-trigger>
        <ui-tooltip-content side-offset="6" data-tooltip-for="${tooltipId}"></ui-tooltip-content>
      </ui-tooltip>`,
    );
    connectTooltip(this, tooltipId, {});
    return {
      badge: this.querySelector<HTMLElement>(".molat-sync-badge")!,
      icon: this.querySelector<HTMLElement>(".molat-sync-icon")!,
      label: this.querySelector<HTMLElement>(".molat-sync-label")!,
      detail: this.querySelector<HTMLElement>("ui-tooltip-content")!,
    };
  }
}

define("molat-sync-status", MolatSyncStatus);

declare global {
  interface HTMLElementTagNameMap {
    "molat-sync-status": MolatSyncStatus;
  }
}
