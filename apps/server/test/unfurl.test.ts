import { UnfurlError, memoryCache, type EmbedData, type UnfurlOptions } from "@molat/embeds/server";
import { describe, expect, it, vi } from "vitest";
import { createTokenAuthorizer, signToken } from "../src/auth.ts";
import { addressKey, clientAddress, createUnfurlRoute, defaultUnfurlLimits, KeyedBuckets, renderUnfurlMetrics, type UnfurlLimits, type UnfurlRequest, type UnfurlRouteOptions } from "../src/unfurl.ts";

const secret = "unit-test-secret-unit-test-secret";
const page = "https://example.com/article";

function token(sub = "alice", doc = "doc-1", ttlSeconds = 60): string {
  return signToken(secret, { sub, doc, access: "read", exp: Math.floor(Date.now() / 1000) + ttlSeconds });
}

const roomy: UnfurlLimits = { ...defaultUnfurlLimits, actorRate: { perSecond: 1, burst: 100 }, addressRate: { perSecond: 1, burst: 100 }, maxConcurrent: 4, maxQueued: 4 };

/** A route whose fetches resolve with a title named after the URL and, like unfurl(), fill the cache. */
function setup(overrides: Partial<UnfurlRouteOptions> = {}) {
  let clock = 0;
  const fetches: string[] = [];
  const fetchEmbed = vi.fn(async (url: string, options: UnfurlOptions): Promise<EmbedData> => {
    fetches.push(url);
    const data: EmbedData = { provider: "link", id: "", url, title: `Title of ${url}` };
    await options.cache?.set(url, data, options.ttlSeconds ?? 86_400);
    return data;
  });
  const route = createUnfurlRoute({
    authorize: createTokenAuthorizer(secret),
    isDocumentId: (id) => /^[a-z0-9-]{1,64}$/.test(id),
    limits: roomy,
    fetchEmbed,
    now: () => clock,
    ...overrides,
  });
  const ask = (url = page, request: Partial<UnfurlRequest> = {}) =>
    route.handle({ method: "GET", url: `/unfurl?doc=doc-1&url=${encodeURIComponent(url)}`, authorization: `Bearer ${token()}`, address: "203.0.113.7", ...request });
  return { route, ask, fetches, fetchEmbed, advance: (ms: number) => (clock += ms) };
}

describe("GET /unfurl", () => {
  it("answers an authorized caller with the unfurled page", async () => {
    const { ask } = setup();
    const answer = await ask();
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ provider: "link", id: "", url: page, title: `Title of ${page}` });
    expect(answer.headers["cache-control"]).toBe("private, max-age=3600");
    expect(answer.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("refuses callers without a valid token for the document, before fetching anything", async () => {
    const { ask, fetches } = setup();
    const statuses = await Promise.all([
      ask(page, { authorization: undefined }),
      ask(page, { authorization: "Basic abc" }),
      ask(page, { authorization: "Bearer not-a-token" }),
      ask(page, { authorization: `Bearer ${token("alice", "other-doc")}` }),
      ask(page, { authorization: `Bearer ${signToken("another-secret-another-secret-xx", { sub: "alice", doc: "doc-1", access: "edit", exp: Math.floor(Date.now() / 1000) + 60 })}` }),
      ask(page, { authorization: `Bearer ${token("alice", "doc-1", -10)}` }),
    ]);
    expect(statuses.map((answer) => answer.status)).toEqual([401, 401, 401, 401, 401, 401]);
    expect(statuses[0]!.headers["www-authenticate"]).toBe("Bearer");
    expect(fetches).toEqual([]);
  });

  it("refuses an authorizer that throws, and expired authorizations it returns", async () => {
    const throwing = setup({ authorize: async () => Promise.reject(new Error("store down")) });
    expect((await throwing.ask()).status).toBe(401);
    const expired = setup({ authorize: async () => ({ actor: "alice", access: "read", expiresAt: Date.now() - 1 }) });
    expect((await expired.ask()).status).toBe(401);
  });

  it("needs a document id and an http(s) URL, and only GET", async () => {
    const { route, ask, fetches } = setup();
    const authorization = `Bearer ${token()}`;
    expect((await route.handle({ method: "GET", url: `/unfurl?url=${page}`, authorization, address: "203.0.113.7" })).status).toBe(400);
    expect((await route.handle({ method: "GET", url: `/unfurl?doc=../x&url=${page}`, authorization, address: "203.0.113.7" })).status).toBe(400);
    expect((await ask("javascript:alert(1)")).status).toBe(400);
    expect((await ask("")).status).toBe(400);
    const post = await route.handle({ method: "POST", url: "/unfurl", authorization, address: "203.0.113.7" });
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe("GET");
    expect(fetches).toEqual([]);
  });

  it("answers a cached URL without fetching or spending budget", async () => {
    const { ask, fetches } = setup({ limits: { ...roomy, actorRate: { perSecond: 1, burst: 1 } } });
    expect((await ask()).status).toBe(200);
    for (let i = 0; i < 5; i++) {
      const again = await ask();
      expect(again.status).toBe(200);
      expect(JSON.parse(again.body).title).toBe(`Title of ${page}`);
    }
    expect(fetches).toEqual([page]);
    // The one token went on the first fetch; a new URL is over budget.
    expect((await ask("https://example.com/other")).status).toBe(429);
  });

  it("makes callers asking for a URL already being fetched wait for that fetch, at no cost", async () => {
    let finish: (data: EmbedData) => void = () => {};
    const fetchEmbed = vi.fn(() => new Promise<EmbedData>((resolve) => (finish = resolve)));
    const { ask } = setup({ fetchEmbed, limits: { ...roomy, actorRate: { perSecond: 1, burst: 1 } } });
    const answers = [ask(), ask(), ask()];
    await vi.waitFor(() => expect(fetchEmbed).toHaveBeenCalledTimes(1));
    finish({ provider: "link", id: "", url: page, title: "Shared" });
    expect((await Promise.all(answers)).map((answer) => [answer.status, JSON.parse(answer.body).title])).toEqual([
      [200, "Shared"],
      [200, "Shared"],
      [200, "Shared"],
    ]);
  });

  it("limits each actor with 429 and Retry-After, leaving other actors alone", async () => {
    const { ask, advance } = setup({ limits: { ...roomy, actorRate: { perSecond: 1, burst: 2 } } });
    const as = (sub: string, n: number) => ask(`https://example.com/${sub}/${n}`, { authorization: `Bearer ${token(sub)}` });
    expect((await as("alice", 1)).status).toBe(200);
    expect((await as("alice", 2)).status).toBe(200);
    const refused = await as("alice", 3);
    expect(refused.status).toBe(429);
    expect(refused.headers["retry-after"]).toBe("1");
    expect(JSON.parse(refused.body)).toEqual({ error: "rate-limited", limit: "actor" });
    expect((await as("bob", 1)).status).toBe(200);
    advance(1000);
    expect((await as("alice", 4)).status).toBe(200);
  });

  it("limits each address across actors, with an IPv6 /64 as one address", async () => {
    const { ask } = setup({ limits: { ...roomy, addressRate: { perSecond: 1, burst: 2 } } });
    const from = (address: string, sub: string, n: number) => ask(`https://example.com/${n}`, { address, authorization: `Bearer ${token(sub)}` });
    expect((await from("2001:db8:1:2::1", "alice", 1)).status).toBe(200);
    expect((await from("2001:db8:1:2:ffff::9", "bob", 2)).status).toBe(200);
    const refused = await from("2001:db8:1:2::abcd", "carol", 3);
    expect(refused.status).toBe(429);
    expect(JSON.parse(refused.body)).toEqual({ error: "rate-limited", limit: "address" });
    expect((await from("2001:db8:1:3::1", "carol", 4)).status).toBe(200);
  });

  it("charges a refused actor's retries to that actor only, not to others at the same address", async () => {
    const { ask } = setup({ limits: { ...roomy, actorRate: { perSecond: 1, burst: 1 }, addressRate: { perSecond: 1, burst: 3 } } });
    const as = (sub: string, n: number) => ask(`https://example.com/${sub}/${n}`, { authorization: `Bearer ${token(sub)}` });
    expect((await as("alice", 1)).status).toBe(200);
    for (let n = 2; n < 10; n++) expect(JSON.parse((await as("alice", n)).body)).toEqual({ error: "rate-limited", limit: "actor" });
    expect((await as("bob", 1)).status).toBe(200);
  });

  it("runs at most maxConcurrent fetches, queues maxQueued more, and answers 503 past that", async () => {
    const finishers: Array<() => void> = [];
    let running = 0;
    let mostRunning = 0;
    const fetchEmbed = vi.fn(async (url: string): Promise<EmbedData> => {
      running++;
      mostRunning = Math.max(mostRunning, running);
      await new Promise<void>((resolve) => finishers.push(resolve));
      running--;
      return { provider: "link", id: "", url };
    });
    const { ask } = setup({ fetchEmbed, limits: { ...roomy, maxConcurrent: 2, maxQueued: 1 } });
    const answers = [1, 2, 3].map((n) => ask(`https://example.com/${n}`));
    await vi.waitFor(() => expect(fetchEmbed).toHaveBeenCalledTimes(2));
    const busy = await ask("https://example.com/4");
    expect(busy.status).toBe(503);
    // By then everything queued now has run or been refused.
    expect(busy.headers["retry-after"]).toBe("10");
    let isDone = false;
    void Promise.all(answers).then(() => (isDone = true));
    while (!isDone) {
      finishers.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect((await Promise.all(answers)).map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect(mostRunning).toBe(2);
    expect(fetchEmbed).toHaveBeenCalledTimes(3);
  });

  it("passes unfurl errors on with their status, and doesn't cache them", async () => {
    const errors: unknown[] = [new UnfurlError("blocked-address"), new UnfurlError("timeout"), new UnfurlError("upstream-status"), new TypeError("socket")];
    const fetchEmbed = vi.fn(async () => {
      throw errors.shift();
    });
    const { ask } = setup({ fetchEmbed });
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push(await ask());
    expect(answers.map((answer) => [answer.status, JSON.parse(answer.body).error])).toEqual([
      [400, "blocked-address"],
      [504, "timeout"],
      [502, "upstream-status"],
      [502, "network"],
    ]);
    expect(fetchEmbed).toHaveBeenCalledTimes(4);
  });

  it("caches through the cache it is given, under the normalized URL", async () => {
    const cache = memoryCache(10);
    const { ask, fetches, fetchEmbed } = setup({ cache, cacheSeconds: 60 });
    // unfurl() writes the cache, and the test fetcher stands in for it; seed it the way unfurl() would.
    await cache.set(page, { provider: "link", id: "", url: page, title: "From cache" }, 60);
    expect(JSON.parse((await ask("HTTPS://EXAMPLE.com/article")).body).title).toBe("From cache");
    expect(fetches).toEqual([]);
    await ask("https://example.com/new");
    expect(fetchEmbed).toHaveBeenCalledWith("https://example.com/new", expect.objectContaining({ cache, ttlSeconds: 60 }));
  });

  it("counts how each request ended, for /metrics", async () => {
    const { route, ask } = setup({ limits: { ...roomy, actorRate: { perSecond: 1, burst: 1 } } });
    await ask();
    await ask();
    await ask("https://example.com/2");
    await ask(page, { authorization: undefined });
    expect(renderUnfurlMetrics(route.results)).toBe(
      [
        "# HELP molat_unfurl_requests_total Unfurl requests, by how they ended.",
        "# TYPE molat_unfurl_requests_total counter",
        'molat_unfurl_requests_total{result="fetched"} 1',
        'molat_unfurl_requests_total{result="cached"} 1',
        'molat_unfurl_requests_total{result="rate-limited-actor"} 1',
        'molat_unfurl_requests_total{result="unauthorized"} 1',
        "",
      ].join("\n"),
    );
  });
});

describe("GET /unfurl under load", () => {
  /** A fetcher whose fetches for `slow` URLs settle only when released, or never. */
  function heldFetches(isSlow: (url: string) => boolean) {
    const held: Array<{ url: string; signal: AbortSignal | undefined; release: () => void }> = [];
    const started: string[] = [];
    const fetchEmbed = vi.fn((url: string, options: UnfurlOptions) => {
      started.push(url);
      const data: EmbedData = { provider: "link", id: "", url };
      if (!isSlow(url)) return Promise.resolve(data);
      return new Promise<EmbedData>((resolve) => held.push({ url, signal: options.signal, release: () => resolve(data) }));
    });
    return { fetchEmbed, held, started };
  }
  const as = (sub: string) => `Bearer ${token(sub)}`;
  /** Resolves with the answer, or with "pending" if none came within `ms`. */
  const within = <T,>(promise: Promise<T>, ms: number) => Promise.race([promise, new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), ms))]);

  // The two probes from the review of fa5407a.
  it("answers another actor promptly while one actor's burst of 60 slow URLs is under way", async () => {
    const { fetchEmbed } = heldFetches((url) => url.includes("/slow/"));
    const { ask } = setup({ fetchEmbed, limits: defaultUnfurlLimits });
    const burst = Array.from({ length: 60 }, (_, n) => ask(`https://slow.example/slow/${n}`, { authorization: as("alice"), address: "203.0.113.1" }));
    const other = await within(ask("https://example.com/quick", { authorization: as("bob"), address: "198.51.100.2" }), 200);
    expect(other === "pending" ? "pending" : other.status).toBe(200);
    void burst;
  });

  it("doesn't let five actors at one address make other callers wait for a full queue or get 503", async () => {
    const releases: Array<() => void> = [];
    const fetchEmbed = vi.fn((url: string) => new Promise<EmbedData>((resolve) => releases.push(() => resolve({ provider: "link", id: "", url }))));
    const { ask } = setup({ fetchEmbed, limits: defaultUnfurlLimits });
    const crowd = ["a", "b", "c", "d", "e"].flatMap((sub) =>
      Array.from({ length: 60 }, (_, n) => ask(`https://example.com/${sub}/${n}`, { authorization: as(sub), address: "203.0.113.1" })),
    );
    const other = ask("https://example.com/other", { authorization: as("carol"), address: "198.51.100.2" });
    // Slots free up one at a time; the other caller's line is served within the first round.
    let answer: Awaited<typeof other> | "pending" = "pending";
    for (let round = 0; round < 40 && answer === "pending"; round++) {
      releases.shift()?.();
      answer = await within(other, 5);
    }
    expect(answer === "pending" ? "pending" : answer.status).toBe(200);
    for (const release of releases.splice(0)) release();
    void crowd;
  });

  // The two probes from the review of a710ae7.
  it("serves a fresh actor while 25 actors on 5 addresses each send 60 slow URLs", async () => {
    const { fetchEmbed, held } = heldFetches((url) => url.includes("/slow/"));
    const { ask } = setup({ fetchEmbed, limits: defaultUnfurlLimits });
    const crowd = Array.from({ length: 25 }, (_, actor) =>
      Array.from({ length: 60 }, (_, n) => ask(`https://slow.example/slow/${actor}/${n}`, { authorization: as(`actor-${actor}`), address: `203.0.113.${actor % 5}` })),
    ).flat();
    await vi.waitFor(() => expect(held).toHaveLength(defaultUnfurlLimits.maxConcurrent));
    const fresh = ask("https://slow.example/slow/fresh", { authorization: as("fresh"), address: "198.51.100.9" });
    // Let it reach the queue while every slot is still taken and the queue is as full as the crowd can make it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The fresh actor waits its turn: each of the 25 others is served at most once before it.
    const isFreshRunning = () => held.some((fetch) => fetch.url.endsWith("/fresh"));
    for (let released = 0; released < 26 && !isFreshRunning(); released++) {
      held[released]!.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(isFreshRunning()).toBe(true);
    held.find((fetch) => fetch.url.endsWith("/fresh"))!.release();
    expect((await fresh).status).toBe(200);
    for (const fetch of held) fetch.release();
    void crowd;
  });

  it("makes room in a full queue by refusing the newest request of the longest line", async () => {
    const { fetchEmbed, held, started } = heldFetches(() => true);
    const { ask } = setup({ fetchEmbed, limits: { ...roomy, maxConcurrent: 1, maxQueued: 3 } });
    const alice = [0, 1, 2, 3].map((n) => ask(`https://example.com/a/${n}`, { authorization: as("alice") }));
    await vi.waitFor(() => expect(started).toHaveLength(1));
    const bob = ask("https://example.com/b/0", { authorization: as("bob"), address: "198.51.100.2" });
    // alice's newest waiting request makes way for bob, whose line was empty.
    const displaced = await alice[3]!;
    expect([displaced.status, displaced.headers["retry-after"]]).toEqual([503, "10"]);
    // Lines of two (alice) and one (bob): alice's own line is the longest, so her next request is refused.
    expect((await ask("https://example.com/a/4", { authorization: as("alice") })).status).toBe(503);
    let released = 0;
    while (started.length < 4) {
      held[released++]?.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    for (const fetch of held) fetch.release();
    expect((await bob).status).toBe(200);
    expect((await Promise.all(alice.slice(0, 3))).map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect(started).toContain("https://example.com/b/0");
    expect(started).not.toContain("https://example.com/a/3");
  });

  it("makes room with a request nobody shares, before one several callers wait for", async () => {
    const { fetchEmbed, held, started } = heldFetches(() => true);
    const { ask } = setup({ fetchEmbed, limits: { ...roomy, maxConcurrent: 1, maxQueued: 3 } });
    const alice = [0, 1, 2, 3].map((n) => ask(`https://example.com/a/${n}`, { authorization: as("alice") }));
    await vi.waitFor(() => expect(started).toHaveLength(1));
    // carol waits for alice's newest request too.
    const carol = ask("https://example.com/a/3", { authorization: as("carol"), address: "198.51.100.3" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const bob = ask("https://example.com/b/0", { authorization: as("bob"), address: "198.51.100.2" });
    // alice's newest request that only she waits for makes way: one refusal, not two.
    expect((await alice[2]!).status).toBe(503);
    for (let released = 0; started.length < 4; released++) {
      held[released]?.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    for (const fetch of held) fetch.release();
    expect((await Promise.all([alice[0]!, alice[1]!, alice[3]!, carol, bob])).map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200]);
  });

  it("makes room with the request the fewest callers wait for when all of the longest line is shared, and leaves shorter lines alone", async () => {
    const { fetchEmbed, held, started } = heldFetches(() => true);
    const { ask, route } = setup({ fetchEmbed, limits: { ...roomy, maxConcurrent: 1, maxQueued: 4 } });
    const alice = [0, 1, 2, 3].map((n) => ask(`https://example.com/a/${n}`, { authorization: as("alice") }));
    await vi.waitFor(() => expect(started).toHaveLength(1));
    const bob = ask("https://example.com/b/0", { authorization: as("bob"), address: "198.51.100.2" });
    const sharing = [1, 1, 2, 3, 3].map((n) => ask(`https://example.com/a/${n}`, { authorization: as("carol"), address: "198.51.100.3" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const dave = ask("https://example.com/d/0", { authorization: as("dave"), address: "198.51.100.4" });
    // a/2 has two callers, a/1 and a/3 three each. bob's unshared request is in a shorter line, so it stays.
    expect([(await alice[2]!).status, (await sharing[2]!).status]).toEqual([503, 503]);
    expect(route.results.get("busy")).toBe(2);
    for (let released = 0; started.length < 5; released++) {
      held[released]?.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    for (const fetch of held) fetch.release();
    expect((await Promise.all([alice[0]!, alice[1]!, alice[3]!, bob, dave])).map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200]);
    void sharing;
  });

  it("never asks a caller refused by a full queue to wait over a minute", async () => {
    const { fetchEmbed } = heldFetches(() => true);
    const { ask } = setup({ fetchEmbed, limits: { ...roomy, maxConcurrent: 1, maxQueued: 0, queueTimeoutMs: 120_000 } });
    void ask("https://example.com/1", { authorization: as("alice") });
    const refused = await ask("https://example.com/2", { authorization: as("bob") });
    expect([refused.status, refused.headers["retry-after"]]).toEqual([503, "60"]);
  });

  it("queues nothing with maxQueued 0, even while slots are free for other actors", async () => {
    const { fetchEmbed, started } = heldFetches(() => true);
    const { ask } = setup({ fetchEmbed, limits: { ...roomy, maxConcurrent: 16, maxRunningPerActor: 4, maxQueued: 0 } });
    const answers = Array.from({ length: 20 }, (_, n) => ask(`https://example.com/a/${n}`, { authorization: as("alice") }));
    await vi.waitFor(() => expect(started).toHaveLength(4));
    const statuses = await Promise.all(answers.slice(4).map((answer) => within(answer, 50)));
    expect(statuses.map((answer) => (answer === "pending" ? "pending" : answer.status))).toEqual(new Array(16).fill(503));
  });

  it("runs at most maxRunningPerActor fetches for one actor, and gives a freed slot to the actor running fewest", async () => {
    const { fetchEmbed, held, started } = heldFetches(() => true);
    const { ask } = setup({ fetchEmbed, limits: { ...roomy, maxConcurrent: 3, maxRunningPerActor: 2 } });
    for (let n = 0; n < 5; n++) void ask(`https://example.com/a/${n}`, { authorization: as("alice") });
    await vi.waitFor(() => expect(started).toHaveLength(2));
    for (let n = 0; n < 5; n++) void ask(`https://example.com/b/${n}`, { authorization: as("bob") });
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(started).toEqual(["https://example.com/a/0", "https://example.com/a/1", "https://example.com/b/0"]);
    // The server is full (3). alice finishes one: alice and bob each have one running, and alice's line waited longer.
    held[0]!.release();
    await vi.waitFor(() => expect(started).toHaveLength(4));
    expect(started[3]).toBe("https://example.com/a/2");
    // Then bob finishes: bob has none running, alice two, so bob's line goes next.
    held[2]!.release();
    await vi.waitFor(() => expect(started).toHaveLength(5));
    expect(started[4]).toBe("https://example.com/b/1");
  });

  it("gives a freed slot to an actor with nothing running before an actor that already has some", async () => {
    const { fetchEmbed, held, started } = heldFetches(() => true);
    const { ask } = setup({ fetchEmbed, limits: { ...roomy, maxConcurrent: 2, maxRunningPerActor: 2 } });
    for (let n = 0; n < 5; n++) void ask(`https://example.com/a/${n}`, { authorization: as("alice") });
    await vi.waitFor(() => expect(started).toHaveLength(2));
    void ask("https://example.com/b/0", { authorization: as("bob") });
    await new Promise((resolve) => setTimeout(resolve, 10));
    held[0]!.release();
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(started[2]).toBe("https://example.com/b/0");
  });

  it("refuses work past the per-actor and per-address caps, spending no budget", async () => {
    const { fetchEmbed, held, started } = heldFetches(() => true);
    const { ask } = setup({ fetchEmbed, limits: { ...roomy, maxInProgressPerActor: 2, maxInProgressPerAddress: 3, actorRate: { perSecond: 1, burst: 3 } } });
    const work = [ask("https://example.com/a/0", { authorization: as("alice") }), ask("https://example.com/a/1", { authorization: as("alice") })];
    await vi.waitFor(() => expect(started).toHaveLength(2));
    const actorFull = await ask("https://example.com/a/2", { authorization: as("alice") });
    expect([actorFull.status, JSON.parse(actorFull.body)]).toEqual([429, { error: "too-many-in-progress", limit: "actor" }]);
    work.push(ask("https://example.com/b/0", { authorization: as("bob") }));
    await vi.waitFor(() => expect(started).toHaveLength(3));
    const addressFull = await ask("https://example.com/c/0", { authorization: as("carol") });
    expect([addressFull.status, JSON.parse(addressFull.body)]).toEqual([429, { error: "too-many-in-progress", limit: "address" }]);
    for (const fetch of held) fetch.release();
    expect((await Promise.all(work)).map((answer) => answer.status)).toEqual([200, 200, 200]);
    // The refusal spent none of alice's three tokens: one is left, then her budget is used up.
    const third = ask("https://example.com/a/3", { authorization: as("alice") });
    await vi.waitFor(() => expect(started).toHaveLength(4));
    held[3]!.release();
    expect((await third).status).toBe(200);
    expect(JSON.parse((await ask("https://example.com/a/4", { authorization: as("alice") })).body)).toEqual({ error: "rate-limited", limit: "actor" });
  });

  it("answers 503 to work that waited past the queue deadline, without running it", async () => {
    const { fetchEmbed, started } = heldFetches((url) => url.endsWith("/first"));
    const { ask } = setup({ fetchEmbed, limits: { ...roomy, maxConcurrent: 1, queueTimeoutMs: 50 } });
    void ask("https://example.com/first", { authorization: as("alice") });
    const late = await within(ask("https://example.com/second", { authorization: as("bob") }), 1000);
    expect(late === "pending" ? "pending" : [late.status, JSON.parse(late.body)]).toEqual([503, { error: "busy" }]);
    expect(started).toEqual(["https://example.com/first"]);
  });

  it("drops queued work whose caller has gone, and aborts a running fetch nobody else waits for", async () => {
    const { fetchEmbed, held, started } = heldFetches(() => true);
    const { route } = setup({ fetchEmbed, limits: { ...roomy, maxConcurrent: 1 } });
    const request = (url: string, sub: string) => ({ method: "GET", url: `/unfurl?doc=doc-1&url=${encodeURIComponent(url)}`, authorization: as(sub), address: "203.0.113.7" });
    const running = new AbortController();
    const queued = new AbortController();
    const first = route.handle(request("https://example.com/1", "alice"), running.signal);
    const second = route.handle(request("https://example.com/2", "bob"), queued.signal);
    await vi.waitFor(() => expect(started).toHaveLength(1));
    queued.abort();
    expect((await second).status).toBe(499);
    running.abort();
    expect((await within(first, 0)) === "pending" || (await first).status === 499).toBe(true);
    expect(held[0]!.signal?.aborted).toBe(true);
    // The slot is free again, and the dropped request never ran.
    held[0]!.release();
    void route.handle(request("https://example.com/3", "carol"));
    await vi.waitFor(() => expect(started).toEqual(["https://example.com/1", "https://example.com/3"]));
  });

  it("keeps a fetch going while another caller still waits for it", async () => {
    const { fetchEmbed, held } = heldFetches(() => true);
    const { route } = setup({ fetchEmbed });
    const request = (sub: string) => ({ method: "GET", url: `/unfurl?doc=doc-1&url=${encodeURIComponent(page)}`, authorization: as(sub), address: "203.0.113.7" });
    const leaving = new AbortController();
    const gone = route.handle(request("alice"), leaving.signal);
    const staying = route.handle(request("bob"), new AbortController().signal);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    leaving.abort();
    expect(held[0]!.signal?.aborted).toBe(false);
    held[0]!.release();
    expect((await staying).status).toBe(200);
    void gone;
  });
});

describe("KeyedBuckets", () => {
  it("forgets keys idle long enough to have refilled, and keeps at most maxKeys", () => {
    let clock = 0;
    const buckets = new KeyedBuckets({ perSecond: 1, burst: 2 }, 3, () => clock);
    expect(buckets.take("a")).toBe(true);
    expect(buckets.take("a")).toBe(true);
    expect(buckets.take("a")).toBe(false);
    buckets.take("b");
    buckets.take("c");
    buckets.take("d");
    expect(buckets.size).toBe(3);
    clock += 2000;
    buckets.take("e");
    expect(buckets.size).toBe(1);
  });

  it("stays small under a flood of new keys", () => {
    const buckets = new KeyedBuckets({ perSecond: 1, burst: 10 }, 1000, () => 0);
    for (let i = 0; i < 100_000; i++) buckets.take(`10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`);
    expect(buckets.size).toBe(1000);
  });
});

describe("client addresses", () => {
  it("uses the socket peer unless proxies are trusted, then counts hops from the right", () => {
    expect(clientAddress("198.51.100.1", "203.0.113.9", 0)).toBe("198.51.100.1");
    expect(clientAddress("198.51.100.1", "1.1.1.1, 203.0.113.9", 1)).toBe("203.0.113.9");
    expect(clientAddress("198.51.100.1", "1.1.1.1, 203.0.113.9, 10.0.0.2", 2)).toBe("203.0.113.9");
    expect(clientAddress("198.51.100.1", ["1.1.1.1", "203.0.113.9"], 1)).toBe("203.0.113.9");
    // Fewer hops than trusted proxies, or a value that isn't an address: the peer.
    expect(clientAddress("198.51.100.1", "203.0.113.9", 2)).toBe("198.51.100.1");
    expect(clientAddress("198.51.100.1", "spoofed", 1)).toBe("198.51.100.1");
    expect(clientAddress("198.51.100.1", undefined, 1)).toBe("198.51.100.1");
  });

  it("keys IPv4 as is, IPv4-mapped IPv6 as IPv4, and IPv6 by /64", () => {
    expect(addressKey("203.0.113.9")).toBe("203.0.113.9");
    expect(addressKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(addressKey("::ffff:cb00:7109")).toBe("203.0.113.9");
    expect(addressKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:DB8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(addressKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
    expect(addressKey("2001:db8::")).toBe("2001:db8:0:0::/64");
  });
});
