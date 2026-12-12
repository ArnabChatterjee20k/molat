import { describe, expect, it } from "vitest";
import { auditJsonLines, contentHash, InMemoryAuditLog, type AuditEvent } from "../src/index.ts";

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

function ticking(): () => Date {
  let ms = Date.UTC(2026, 11, 12, 9);
  return () => new Date((ms += 1000));
}

describe("InMemoryAuditLog", () => {
  it("appends events with an id and time, and records the agent's model and run", async () => {
    const log = new InMemoryAuditLog(ticking());
    const event = await log.append({
      actor: { kind: "agent", id: "a1", model: "claude-x", runId: "run-7" },
      action: "document.edit",
      resource: { kind: "document", id: "d1" },
      beforeHash: await contentHash({ blocks: [] }),
      afterHash: await contentHash({ blocks: [{ id: "b1", type: "paragraph" }] }),
      requestId: "req-1",
    });
    expect(event).toMatchObject({ time: "2026-12-12T09:00:01.000Z", actor: { model: "claude-x", runId: "run-7" }, requestId: "req-1" });
    expect(event.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(event.beforeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("cannot be changed after the fact", async () => {
    const log = new InMemoryAuditLog();
    const entry = { actor: { kind: "user" as const, id: "ana" }, action: "sign-in", resource: { kind: "session", id: "s1" }, requestId: "r" };
    const event = await log.append(entry);
    expect(() => {
      (event as { action: string }).action = "nothing";
    }).toThrow(TypeError);
    expect(() => {
      (event.actor as { id: string }).id = "someone";
    }).toThrow(TypeError);
    (entry as { action: string }).action = "changed by the caller later";
    const [stored] = await collect(log.list());
    expect(stored?.action).toBe("sign-in");
    expect(stored?.actor.id).toBe("ana");
    expect("update" in log || "delete" in log || "remove" in log).toBe(false);
  });

  it("filters by time, actor and resource, in append order", async () => {
    const log = new InMemoryAuditLog(ticking());
    const add = (actorId: string, resourceId: string) =>
      log.append({ actor: { kind: "user", id: actorId }, action: "document.edit", resource: { kind: "document", id: resourceId }, requestId: "r" });
    await add("ana", "d1"); // 09:00:01
    await add("ben", "d1"); // 09:00:02
    await add("ana", "d2"); // 09:00:03
    const ids = (events: AuditEvent[]) => events.map((e) => `${e.actor.id}/${e.resource.id}`);
    expect(ids(await collect(log.list({ actorId: "ana" })))).toEqual(["ana/d1", "ana/d2"]);
    expect(ids(await collect(log.list({ resourceId: "d1" })))).toEqual(["ana/d1", "ben/d1"]);
    expect(ids(await collect(log.list({ since: "2026-12-12T09:00:02.000Z", until: "2026-12-12T09:00:03.000Z" })))).toEqual(["ben/d1"]);
  });

  it("compares bounds as times, so a bound without milliseconds still matches", async () => {
    const log = new InMemoryAuditLog(ticking());
    await log.append({ actor: { kind: "user", id: "ana" }, action: "sign-in", resource: { kind: "session", id: "s1" }, requestId: "r" }); // 09:00:01.000
    expect(await collect(log.list({ since: "2026-12-12T09:00:01Z" }))).toHaveLength(1);
    expect(await collect(log.list({ until: "2026-12-12T09:00:01Z" }))).toHaveLength(0);
    expect(await collect(log.list({ since: "2026-12-12T10:00:01+01:00" }))).toHaveLength(1);
  });
});

describe("auditJsonLines", () => {
  it("writes one parseable JSON object per line", async () => {
    const log = new InMemoryAuditLog(ticking());
    await log.append({ actor: { kind: "system", id: "scim" }, action: "scim.user.create", resource: { kind: "user", id: "u1" }, requestId: "r1" });
    await log.append({ actor: { kind: "user", id: "ana" }, action: "sign-in", resource: { kind: "session", id: "s\n1" }, requestId: "r2" });
    const text = (await collect(auditJsonLines(log.list()))).join("");
    const lines = text.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe("");
    expect(lines.slice(0, 2).map((line) => JSON.parse(line).requestId)).toEqual(["r1", "r2"]);
  });
});

describe("contentHash", () => {
  it("is the same for equal values whatever the key order", async () => {
    expect(await contentHash({ a: 1, b: [1, { c: null, d: "x" }] })).toBe(await contentHash({ b: [1, { d: "x", c: null }], a: 1 }));
    expect(await contentHash({ a: 1 })).not.toBe(await contentHash({ a: 2 }));
  });

  it("is the SHA-256 of compact JSON with sorted keys", async () => {
    // sha256 of {"a":[1,true],"b":"x"}
    expect(await contentHash({ b: "x", a: [1, true] })).toBe("sha256:840356ff5ef245669d78940c5345c77f291c7ecb3f850515822005da36b2cb0c");
  });
});
