// The audit log: an append-only record of what each person, agent or system process did.
import type { Actor, JsonValue } from "@molat/engine";

/** One thing that happened. Never changed or removed once written. */
export interface AuditEvent {
  readonly id: string;
  /** ISO 8601, UTC. */
  readonly time: string;
  /** Who did it. For agents this carries the model and run id. */
  readonly actor: Actor;
  /** What was done, e.g. `document.edit`, `scim.user.create`, `sign-in`. */
  readonly action: string;
  readonly resource: { readonly kind: string; readonly id: string };
  /** `contentHash` of the resource before and after, when it changed. */
  readonly beforeHash?: string;
  readonly afterHash?: string;
  /** The request that caused it, to join with server logs. */
  readonly requestId: string;
}

/** The fields a caller supplies; the log assigns `id` and `time`. */
export type AuditEntry = Omit<AuditEvent, "id" | "time">;

export interface AuditQuery {
  /** Inclusive lower bound, ISO 8601. */
  readonly since?: string;
  /** Exclusive upper bound, ISO 8601. */
  readonly until?: string;
  readonly actorId?: string;
  readonly resourceId?: string;
}

/** Where audit events are kept. There is no update or delete: storage must refuse them too. */
export interface AuditLog {
  append(entry: AuditEntry): Promise<AuditEvent>;
  /** Events in the order they were appended. */
  list(query?: AuditQuery): AsyncIterable<AuditEvent>;
}

/** An audit log held in memory, for tests and single-process development. */
export class InMemoryAuditLog implements AuditLog {
  readonly #events: AuditEvent[] = [];
  readonly #clock: () => Date;

  constructor(clock: () => Date = () => new Date()) {
    this.#clock = clock;
  }

  async append(entry: AuditEntry): Promise<AuditEvent> {
    const event: AuditEvent = deepFreeze({ ...structuredClone(entry), id: crypto.randomUUID(), time: this.#clock().toISOString() });
    this.#events.push(event);
    return event;
  }

  async *list(query: AuditQuery = {}): AsyncIterable<AuditEvent> {
    const since = query.since === undefined ? undefined : timeOf(query.since);
    const until = query.until === undefined ? undefined : timeOf(query.until);
    for (const event of this.#events) {
      const time = Date.parse(event.time);
      if (since !== undefined && time < since) continue;
      if (until !== undefined && time >= until) continue;
      if (query.actorId !== undefined && event.actor.id !== query.actorId) continue;
      if (query.resourceId !== undefined && event.resource.id !== query.resourceId) continue;
      yield event;
    }
  }
}

/** Audit events as JSON Lines (one JSON object and a newline per event), for export to a SIEM. */
export async function* auditJsonLines(events: AsyncIterable<AuditEvent>): AsyncIterable<string> {
  for await (const event of events) yield JSON.stringify(event) + "\n";
}

/** `sha256:<hex>` of a JSON value, with object keys sorted so equal values hash equally. */
export async function contentHash(value: JsonValue): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "sha256:" + Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function timeOf(bound: string): number {
  const time = Date.parse(bound);
  if (Number.isNaN(time)) throw new RangeError(`${bound} is not an ISO 8601 time`);
  return time;
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] as JsonValue)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
