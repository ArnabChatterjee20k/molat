import { UnfurlError, memoryCache, type EmbedData, type UnfurlOptions } from "@molat/embeds/server";
import { describe, expect, it, vi } from "vitest";
import { createTokenAuthorizer, signToken } from "../src/auth.ts";
import { addressKey, clientAddress, createUnfurlRoute, KeyedBuckets, renderUnfurlMetrics, type UnfurlLimits, type UnfurlRequest, type UnfurlRouteOptions } from "../src/unfurl.ts";

const secret = "unit-test-secret-unit-test-secret";
const page = "https://example.com/article";

function token(sub = "alice", doc = "doc-1", ttlSeconds = 60): string {
  return signToken(secret, { sub, doc, access: "read", exp: Math.floor(Date.now() / 1000) + ttlSeconds });
}

const roomy: UnfurlLimits = { actorRate: { perSecond: 1, burst: 100 }, addressRate: { perSecond: 1, burst: 100 }, maxConcurrent: 4, maxQueued: 4 };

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
    expect(busy.headers["retry-after"]).toBe("1");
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
