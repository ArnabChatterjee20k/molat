// What the kit doesn't pin down: Appwrite's errors in the editor's terms, the seq claim under contention, a session
// that ends, untrusted presence written past the adapter, uploads, and malformed rows.
import { isBackendError, type BackendErrorKind, type PresencePeer } from "@molat/backend";
import { AppwriteException, Client, ID, Presences, TablesDB } from "appwrite";
import { createManualClock } from "@molat/backend-conformance";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { backendErrorFrom, createAppwriteAssetStore, createAppwriteDocumentStore, createAppwritePresenceChannel, createAppwriteUpdateChannel, maxPeersPerActor } from "../src/index.ts";
import type { MockAppwrite } from "./mock-appwrite.ts";
import { projectFor, startProject } from "./project.ts";

let appwrite: MockAppwrite;
beforeAll(async () => {
  appwrite = await startProject();
});
afterAll(() => appwrite.close());

async function kindOf(promise: Promise<unknown>): Promise<BackendErrorKind | "resolved"> {
  return promise.then(
    () => "resolved" as const,
    (error: unknown) => (isBackendError(error) ? error.kind : (`not a BackendError: ${String(error)}` as BackendErrorKind)),
  );
}

describe("Appwrite adapters", () => {
  it.each([
    [401, "user_unauthorized", "forbidden"],
    [401, "user_session_not_found", "unauthorized"],
    [401, "general_unauthorized_scope", "unauthorized"],
    [404, "row_not_found", "not-found"],
    [409, "row_already_exists", "conflict"],
    [400, "storage_invalid_file_size", "too-large"],
    [400, "general_argument_invalid", "invalid"],
    [429, "general_rate_limit_exceeded", "rate-limited"],
    [503, "general_service_disabled", "unavailable"],
    [0, "", "offline"],
  ] as const)("maps %i %s to %s", (code, type, kind) => {
    expect(backendErrorFrom(new AppwriteException("x", code, type)).kind).toBe(kind);
  });

  it("maps a failure that isn't Appwrite's answer (no network) to offline", () => {
    expect(backendErrorFrom(new TypeError("fetch failed")).kind).toBe("offline");
  });

  it("gives concurrent sends gap-free, unique seqs, and stores every one", async () => {
    const senders = Array.from({ length: 8 }, () => createAppwriteUpdateChannel(projectFor(appwrite, "editor"), "contended"));
    await Promise.all(senders.flatMap((sender, index) => [sender.send(new Uint8Array([index, 1])), sender.send(new Uint8Array([index, 2]))]));
    const seqs = appwrite
      .rows("updates")
      .filter((row) => row.documentId === "contended")
      .map((row) => row.seq as number)
      .sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 16 }, (_, index) => index + 1));
    for (const sender of senders) sender.close();
  });

  it("reports unauthorized, not forbidden, once the session has ended", async () => {
    const client = new Client().setEndpoint(appwrite.endpoint).setProject(appwrite.project);
    const secret = appwrite.signIn({ id: "leaving", name: "Leaving", labels: ["molat-member", "molat-editor"] });
    client.setSession(secret);
    const store = createAppwriteDocumentStore({ client });
    await store.save("ending", { blocks: [] }, null);
    appwrite.signOut(secret);
    expect(await kindOf(store.load("ending"))).toBe("unauthorized");
  });

  it("delivers an update sent right after subscribing, though Realtime isn't connected yet", async () => {
    const writer = createAppwriteUpdateChannel(projectFor(appwrite, "editor"), "early");
    const reader = createAppwriteUpdateChannel({ ...projectFor(appwrite, "editor"), pollMs: 200 }, "early");
    const received: Uint8Array[] = [];
    reader.subscribe((updates) => received.push(...updates));
    await writer.send(new Uint8Array([7, 7, 7]));
    await expect.poll(() => received.map((update) => [...update].join(",")), { timeout: 3000 }).toContain("7,7,7");
    writer.close();
    reader.close();
  });

  it("delivers a row that landed after the channel's loadSince and before its first poll", async () => {
    const writer = createAppwriteUpdateChannel(projectFor(appwrite, "editor"), "window");
    const reader = createAppwriteUpdateChannel({ ...projectFor(appwrite, "editor"), pollMs: 200 }, "window");
    await reader.loadSince(null);
    // The row lands now. Realtime's event comes while nobody listens, and the poll hasn't started.
    await writer.send(new Uint8Array([5, 5, 5]));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const received: Uint8Array[] = [];
    reader.subscribe((updates) => received.push(...updates));
    await expect.poll(() => received.map((update) => [...update].join(",")), { timeout: 3000 }).toContain("5,5,5");
    writer.close();
    reader.close();
  });

  it("reports a malformed update row as invalid", async () => {
    const project = projectFor(appwrite, "editor");
    const channel = createAppwriteUpdateChannel(project, "malformed");
    await channel.send(new Uint8Array([1]));
    await new TablesDB(project.client).createRow({ databaseId: "molat", tableId: "updates", rowId: ID.unique(), data: { documentId: "malformed", seq: 2, bytes: "not base64!" } });
    expect(await kindOf(channel.loadSince(null))).toBe("invalid");
    channel.close();
  });

  it("drops a presence state over the cap, written past the adapter, and takes the actor from Appwrite, not the state", async () => {
    const bob = createAppwritePresenceChannel({ ...projectFor(appwrite, "editor", "bob"), }, "room", { pollMs: 200 });
    let seen: readonly PresencePeer[] = [];
    bob.subscribe((peers) => (seen = peers));
    const mallory = projectFor(appwrite, "editor", "mallory");
    const presences = new Presences(mallory.client);
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    const permissions = ['read("label:molat-member")'];
    await presences.upsert({ presenceId: "big", status: "online", permissions, expiresAt, metadata: { documentId: "room", state: { padding: "x".repeat(5000) } } });
    await presences.upsert({ presenceId: "forged", status: "online", permissions, expiresAt, metadata: { documentId: "room", state: { actor: { kind: "user", id: "alice" } }, actor: "alice" } });
    await expect.poll(() => seen.map((peer) => peer.peerId), { timeout: 3000 }).toEqual(["forged"]);
    expect(seen[0]!.actor.id).toBe("mallory");
    bob.close();
  });

  it("ignores a presence log from a signed-in user who isn't a member, written readable by every user", async () => {
    const bob = createAppwritePresenceChannel(projectFor(appwrite, "editor", "bob4"), "members-only", { pollMs: 200 });
    let seen: readonly PresencePeer[] = [];
    bob.subscribe((peers) => (seen = peers));
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    await new Presences(projectFor(appwrite, "outsider", "stranger").client).upsert({
      presenceId: "stranger",
      status: "online",
      permissions: ['read("users")'],
      expiresAt,
      metadata: { documentId: "members-only", state: { anything: 1 } },
    });
    const member = createAppwritePresenceChannel(projectFor(appwrite, "reader", "carol"), "members-only");
    await member.publish({ here: true });
    // Once the member shows up, a list or Realtime has also had its chance to bring the stranger.
    await expect.poll(() => seen.map((peer) => peer.actor.id), { timeout: 3000 }).toContain("carol");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(seen.map((peer) => peer.actor.id)).toEqual(["carol"]);
    member.close();
    bob.close();
  });

  it("shows at most maxPeersPerActor peers for one user, so one user's flood doesn't bury the others", async () => {
    const bob = createAppwritePresenceChannel(projectFor(appwrite, "editor", "bob5"), "flooded", { pollMs: 200 });
    let seen: readonly PresencePeer[] = [];
    bob.subscribe((peers) => (seen = peers));
    const flooder = new Presences(projectFor(appwrite, "reader", "flooder").client);
    const permissions = ['read("label:molat-member")'];
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    for (let i = 0; i < 3 * maxPeersPerActor; i++) {
      await flooder.upsert({ presenceId: `flood${i}`, status: "online", permissions, expiresAt, metadata: { documentId: "flooded", state: { i } } });
    }
    const member = createAppwritePresenceChannel(projectFor(appwrite, "reader", "dave"), "flooded");
    await member.publish({ here: true });
    await expect.poll(() => seen.map((peer) => peer.actor.id), { timeout: 3000 }).toContain("dave");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(seen.filter((peer) => peer.actor.id === "flooder")).toHaveLength(maxPeersPerActor);
    member.close();
    bob.close();
  });

  it("uploads a file and returns an http(s) URL; a file over the bucket's limit is too-large", async () => {
    const assets = createAppwriteAssetStore({ ...projectFor(appwrite, "editor"), maxFileBytes: 8 * 1024 * 1024 });
    const { url } = await assets.upload(new Blob(["hello"], { type: "text/plain" }), { documentId: "d", name: "hello.txt" });
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/storage\/buckets\/assets\/files\/\w+\/view/);
    expect(await kindOf(assets.upload(new Blob([new Uint8Array(2 * 1024 * 1024)]), { documentId: "d", name: "big.bin" }))).toBe("too-large");
  });

  it("comes online by itself once Appwrite answers again, and says so in status", async () => {
    appwrite.setUnavailable(true);
    const channel = createAppwriteUpdateChannel(projectFor(appwrite, "editor"), "outage");
    await expect.poll(() => channel.status.error?.kind).toBe("unavailable");
    expect(channel.status.state).toBe("offline");
    appwrite.setUnavailable(false);
    await expect.poll(() => channel.status.state, { timeout: 4000 }).toBe("online");
    channel.close();
  });

  it("reports why a channel is refused in status: forbidden for an outsider, unauthorized when signed out", async () => {
    const outsider = createAppwriteUpdateChannel(projectFor(appwrite, "outsider"), "refused");
    const signedOut = createAppwriteUpdateChannel(projectFor(appwrite, "signed-out"), "refused");
    await expect.poll(() => [outsider.status.state, outsider.status.error?.kind]).toEqual(["offline", "forbidden"]);
    await expect.poll(() => [signedOut.status.state, signedOut.status.error?.kind]).toEqual(["offline", "unauthorized"]);
    const reader = createAppwriteUpdateChannel(projectFor(appwrite, "reader"), "refused");
    await expect.poll(() => reader.status.state).toBe("online");
    await reader.send(new Uint8Array([1])).catch(() => {});
    expect([reader.status.state, reader.status.isReadOnly]).toEqual(["online", true]);
    for (const channel of [outsider, signedOut, reader]) channel.close();
  });

  it("finds a present peer past Appwrite's first page of presence logs", async () => {
    const others = new Presences(projectFor(appwrite, "editor", "crowd").client);
    const permissions = ['read("label:molat-member")'];
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    for (let i = 0; i < 30; i++) await others.upsert({ presenceId: `other${i}`, status: "online", permissions, expiresAt, metadata: { documentId: "elsewhere", state: {} } });
    await new Presences(projectFor(appwrite, "editor", "late").client).upsert({ presenceId: "late", status: "online", permissions, expiresAt, metadata: { documentId: "paged", state: { here: true } } });
    const bob = createAppwritePresenceChannel(projectFor(appwrite, "editor", "bob2"), "paged");
    let seen: readonly PresencePeer[] = [];
    bob.subscribe((peers) => (seen = peers));
    await expect.poll(() => seen.map((peer) => peer.actor.id)).toEqual(["late"]);
    bob.close();
  });

  it("keeps a peer for staleAfterMs by this client's clock, whatever expiry the publisher's clock wrote", async () => {
    const clock = createManualClock(Date.now());
    const bob = createAppwritePresenceChannel(projectFor(appwrite, "editor", "bob3"), "skewed", { timer: clock });
    let seen: readonly PresencePeer[] = [];
    bob.subscribe((peers) => (seen = peers));
    await new Promise((resolve) => setTimeout(resolve, 300)); // Realtime's socket is up
    // A publisher whose clock is a minute behind writes an expiry that is already past here.
    await new Presences(projectFor(appwrite, "editor", "behind").client).upsert({
      presenceId: "behind",
      status: "online",
      permissions: ['read("label:molat-member")'],
      expiresAt: new Date(Date.now() - 30_000).toISOString(),
      metadata: { documentId: "skewed", state: {} },
    });
    await expect.poll(() => seen.length).toBe(1);
    clock.advance(2000);
    expect(seen).toHaveLength(1);
    clock.advance(30_000);
    expect(seen).toHaveLength(0);
    bob.close();
  });

  it("doesn't bring back a peer dropped as stale when the next list still returns its log", async () => {
    const clock = createManualClock(Date.now());
    const bob = createAppwritePresenceChannel(projectFor(appwrite, "editor", "bob6"), "crashed", { timer: clock, pollMs: 3000 });
    let seen: readonly PresencePeer[] = [];
    bob.subscribe((peers) => (seen = peers));
    // A crashed tab whose clock runs ahead: Appwrite keeps its log for minutes, and it never publishes again.
    await new Presences(projectFor(appwrite, "editor", "ahead").client).upsert({
      presenceId: "ahead",
      status: "online",
      permissions: ['read("label:molat-member")'],
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      metadata: { documentId: "crashed", state: {} },
    });
    clock.advance(3000); // a list finds it
    await expect.poll(() => seen.length).toBe(1);
    clock.advance(30_000); // stale: dropped
    expect(seen).toHaveLength(0);
    // Later lists keep returning it, past the minute after which a departure is forgotten.
    for (let i = 0; i < 25; i++) {
      clock.advance(3000);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    expect(seen).toHaveLength(0);
    bob.close();
  });
});
