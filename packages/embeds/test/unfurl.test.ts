import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EmbedProvider } from "../src/index.ts";
import { createUnfurlHandler, isPublicAddress, memoryCache, unfurl, type UnfurlOptions } from "../src/server/index.ts";

// A fake internet on 127.0.0.1. Names resolve through `resolve` below; nothing leaves the machine.
let server: Server;
let port = 0;
const hits = new Map<string, number>();

const page = (head: string, body = "") => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

function route(path: string, origin: string): { status?: number; type?: string; body?: string | Buffer; headers?: Record<string, string> } | "hang" | "stall-gzip" {
  switch (path) {
    case "/article":
      return {
        body: page(`<title>Fallback</title>
          <meta property="og:title" content="An &amp; article">
          <meta property="og:description" content="Line one
            line\u0000two">
          <meta property="og:image" content="/cover.png">
          <meta property="og:site_name" content="Example">
          <link rel="alternate" type="application/json+oembed" href="${origin.replace("127.0.0.1", "oembed.test")}/oembed">`),
      };
    case "/oembed":
      return { type: "application/json", body: JSON.stringify({ type: "rich", title: "<b>Rich</b>‮ title", author_name: "Someone", thumbnail_url: "javascript:alert(1)", html: "<script>alert(1)</script>" }) };
    case "/half-emoji":
      return { body: page(`<link rel="alternate" type="application/json+oembed" href="${origin.replace("127.0.0.1", "oembed.test")}/oembed-half-emoji">`) };
    case "/oembed-half-emoji":
      // JSON escapes can carry half of a surrogate pair.
      return { type: "application/json", body: JSON.stringify({ type: "rich", title: "Title \uD83D", author_name: "Some\uD83Done", provider_name: "Site \uDE00" }) };
    case "/plain":
      return { body: page('<meta name="twitter:title" content="Plain">') };
    case "/to-metadata":
      return { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } };
    case "/to-internal":
      return { status: 301, headers: { location: `http://internal.test:${port}/secret` } };
    case "/to-mapped":
      return { status: 307, headers: { location: `http://[::ffff:127.0.0.1]:${port}/secret` } };
    case "/to-ipv6-loopback":
      return { status: 302, headers: { location: `http://[::1]:${port}/secret` } };
    case "/to-other-port":
      return { status: 302, headers: { location: "http://page.test:22/" } };
    case "/loop":
      return { status: 302, headers: { location: "/loop" } };
    case "/to-youtube":
      return { status: 301, headers: { location: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5" } };
    case "/gzip-stall":
      return "stall-gzip";
    case "/slow":
      return "hang";
    case "/image":
      return { type: "image/png", body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) };
    case "/huge":
      return { body: page('<meta property="og:title" content="Huge">', "x".repeat(300_000)) };
    case "/gzip":
      return { headers: { "content-encoding": "gzip" }, body: gzipSync(page('<meta property="og:title" content="Zipped">')) };
    case "/post":
      return { body: page('<meta name="twitter:card" content="summary"><meta property="og:image" content="https://cdn.example/avatar.jpg">') };
    case "/post-oembed":
      return {
        type: "application/json",
        body: JSON.stringify({
          type: "rich",
          author_name: "Poster",
          author_url: "/@poster",
          html: '<blockquote><p lang="en">Hello <a href="/x">#world</a> &amp; friends</p>&mdash; Poster <a href="/p/1">May 5, 2014</a></blockquote><script async src="https://widgets.example/w.js"></script>',
        }),
      };
    default:
      return { status: 404, body: "not found" };
  }
}

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    hits.set(path, (hits.get(path) ?? 0) + 1);
    const answer = route(path, `http://127.0.0.1:${port}`);
    if (answer === "hang") return;
    if (answer === "stall-gzip") {
      // Headers and half a gzip stream, then nothing.
      response.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" });
      response.write(gzipSync(page("<title>Never ends</title>", "x".repeat(10_000))).subarray(0, 40));
      return;
    }
    response.writeHead(answer.status ?? 200, { "content-type": answer.type ?? "text/html; charset=utf-8", ...answer.headers });
    response.end(answer.body ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => hits.clear());

const dns: Record<string, readonly string[]> = {
  "page.test": ["127.0.0.1"],
  "oembed.test": ["127.0.0.1"],
  "internal.test": ["10.0.0.5"],
  "mixed.test": ["127.0.0.1", "10.0.0.5"],
  "metadata.test": ["169.254.169.254"],
  "mapped.test": ["::ffff:192.168.0.1"],
};
const lookups: string[] = [];

/** Test policy: the fake server's 127.0.0.1 counts as public; every other rule is the real one. */
function options(extra: UnfurlOptions = {}): UnfurlOptions {
  return {
    ports: [port],
    timeoutMs: 2000,
    resolve: async (hostname) => {
      lookups.push(hostname);
      const addresses = dns[hostname];
      if (addresses === undefined) throw new Error("ENOTFOUND");
      return addresses;
    },
    isAllowedAddress: (address) => address === "127.0.0.1" || isPublicAddress(address),
    ...extra,
  };
}

const at = (path: string, host = "page.test") => `http://${host}:${port}${path}`;

describe("unfurl", () => {
  it("reads OpenGraph and discovered oEmbed, cleaning every field", async () => {
    const data = await unfurl(at("/article"), options());
    expect(data).toMatchObject({
      provider: "oembed",
      id: "",
      url: at("/article"),
      title: "<b>Rich</b> title",
      description: "Line one linetwo",
      siteName: "Example",
      author: "Someone",
      image: at("/cover.png"),
    });
    // A javascript: thumbnail is dropped; provider HTML from a generic oEmbed is never kept.
    expect(data.thumbnail).toBe(at("/cover.png"));
    expect(data.html).toBeUndefined();
    expect(hits.get("/oembed")).toBe(1);
  });

  it("repairs half of a surrogate pair in oEmbed text instead of dropping the field", async () => {
    expect(await unfurl(at("/half-emoji"), options())).toMatchObject({ title: "Title \uFFFD", author: "Some\uFFFDone", siteName: "Site \uFFFD" });
  });

  it("makes a link card from a page without oEmbed", async () => {
    expect(await unfurl(at("/plain"), options())).toMatchObject({ provider: "link", title: "Plain" });
  });

  it("decompresses gzip bodies", async () => {
    expect((await unfurl(at("/gzip"), options())).title).toBe("Zipped");
  });

  it("reads the head of a page larger than the size limit", async () => {
    expect((await unfurl(at("/huge"), options({ maxBytes: 4096 }))).title).toBe("Huge");
  });

  it("follows a short link to a provider and matches the final URL", async () => {
    const data = await unfurl(at("/to-youtube"), options({ ports: [port, 443] }));
    expect(data).toMatchObject({ provider: "youtube", id: "dQw4w9WgXcQ", start: 5, thumbnail: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" });
  });

  it("keeps widget markup only for providers with a widget, and builds a card from it", async () => {
    const social: EmbedProvider = {
      name: "social",
      label: "Social",
      hosts: ["page.test"],
      match: (url) => (url.pathname === "/post" ? { id: "1", kind: "post" } : null),
      oembed: `http://oembed.test:${port}/post-oembed`,
      widget: { scriptSrc: ["https://widgets.example"], frameSrc: [] },
      csp: { frame: [], img: [] },
      docs: ["https://example.com/docs"],
    };
    const data = await unfurl(at("/post"), options({ providers: [social] }));
    expect(data).toMatchObject({
      provider: "social",
      author: "Poster",
      authorUrl: `http://oembed.test:${port}/@poster`,
      description: "Hello #world & friends",
      published: "May 5, 2014",
      avatar: "https://cdn.example/avatar.jpg",
    });
    expect(data.html).toContain("<blockquote>");
  });

  describe("refuses private networks", () => {
    it.each([
      ["loopback literal", "http://127.0.0.1:PORT/article"],
      ["metadata literal", "http://169.254.169.254:PORT/latest/meta-data/"],
      ["IPv6 loopback literal", "http://[::1]:PORT/article"],
      ["IPv4-mapped literal", "http://[::ffff:7f00:1]:PORT/article"],
      ["decimal IPv4", "http://2130706433:PORT/article"],
      ["name resolving to 10/8", "http://internal.test:PORT/article"],
      ["name resolving to metadata", "http://metadata.test:PORT/article"],
      ["name resolving to a mapped private address", "http://mapped.test:PORT/article"],
    ])("%s", async (_name, template) => {
      const target = template.replace("PORT", String(port));
      // The real policy: 127.0.0.1 is not allowed here.
      await expect(unfurl(target, options({ isAllowedAddress: undefined }))).rejects.toMatchObject({ code: "blocked-address" });
      expect(hits.size).toBe(0);
    });

    it.each([
      ["a metadata address", "/to-metadata"],
      ["a name resolving to a private address", "/to-internal"],
      ["an IPv4-mapped loopback", "/to-mapped"],
      ["IPv6 loopback", "/to-ipv6-loopback"],
    ])("after a redirect to %s", async (_name, path) => {
      await expect(unfurl(at(path), options())).rejects.toMatchObject({ code: "blocked-address" });
      expect(hits.get(path)).toBe(1);
      expect(hits.get("/secret")).toBeUndefined();
    });

    it("refuses a name when any of its addresses is private, even if another is allowed", async () => {
      await expect(unfurl(at("/article", "mixed.test"), options())).rejects.toMatchObject({ code: "blocked-address" });
      expect(hits.size).toBe(0);
    });

    it("connects to the address it checked, resolving each name once (no second lookup to rebind)", async () => {
      lookups.length = 0;
      let calls = 0;
      const rebinding = options({
        resolve: async (hostname) => {
          lookups.push(hostname);
          calls++;
          return calls === 1 ? ["127.0.0.1"] : ["10.0.0.9"];
        },
      });
      expect((await unfurl(at("/plain"), rebinding)).title).toBe("Plain");
      expect(lookups).toEqual(["page.test"]);
      expect(hits.get("/plain")).toBe(1);
    });

    it("refuses ports outside the allowed list, also after a redirect", async () => {
      await expect(unfurl(at("/plain"), options({ ports: [80, 443] }))).rejects.toMatchObject({ code: "invalid-url" });
      expect(hits.get("/plain")).toBeUndefined();
      await expect(unfurl(at("/to-other-port"), options())).rejects.toMatchObject({ code: "blocked-port" });
    });
  });

  it("stops after too many redirects", async () => {
    await expect(unfurl(at("/loop"), options({ maxRedirects: 3 }))).rejects.toMatchObject({ code: "too-many-redirects" });
    expect(hits.get("/loop")).toBe(4);
  });

  it("times out a server that never answers", async () => {
    await expect(unfurl(at("/slow"), options({ timeoutMs: 300 }))).rejects.toMatchObject({ code: "timeout" });
  });

  it("times out a compressed body that stops halfway", async () => {
    const started = Date.now();
    await expect(unfurl(at("/gzip-stall"), options({ timeoutMs: 300 }))).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("does not cache a result when nothing could be fetched", async () => {
    const down: EmbedProvider = {
      name: "down",
      label: "Down",
      hosts: ["page.test"],
      match: (url) => (url.pathname === "/gone" ? { id: "1" } : null),
      oembed: `http://oembed.test:${port}/missing`,
      csp: { frame: [], img: [] },
      docs: ["https://example.com/docs"],
    };
    const cache = memoryCache();
    await unfurl(at("/gone"), options({ providers: [down], cache }));
    await unfurl(at("/gone"), options({ providers: [down], cache }));
    expect(hits.get("/missing")).toBe(2);
  });

  it("refuses content that isn't HTML", async () => {
    await expect(unfurl(at("/image"), options())).rejects.toMatchObject({ code: "unsupported-content" });
  });

  it("reports upstream errors", async () => {
    await expect(unfurl(at("/missing"), options())).rejects.toMatchObject({ code: "upstream-status", status: 404 });
  });

  it("caches results for their TTL", async () => {
    let now = 0;
    const cache = memoryCache(10, () => now);
    await unfurl(at("/plain"), options({ cache, ttlSeconds: 60 }));
    await unfurl(at("/plain"), options({ cache, ttlSeconds: 60 }));
    expect(hits.get("/plain")).toBe(1);
    now = 61_000;
    await unfurl(at("/plain"), options({ cache, ttlSeconds: 60 }));
    expect(hits.get("/plain")).toBe(2);
  });
});

describe("memoryCache", () => {
  // The largest result readEmbedData allows: every text field full, every URL 2048 characters, 20 K of html.
  const largest = (n: number) => ({
    provider: "x",
    id: String(n),
    url: `https://example.com/${n}/${"u".repeat(2000)}`,
    title: "t".repeat(300),
    description: "d".repeat(600),
    thumbnail: `https://example.com/${"i".repeat(2030)}`,
    image: `https://example.com/${"j".repeat(2030)}`,
    avatar: `https://example.com/${"k".repeat(2030)}`,
    html: "h".repeat(20_000),
  });
  const sizeOf = (value: unknown) => JSON.stringify(value).length * 2;

  it("holds at most maxBytes, forgetting the least recently used first", () => {
    const maxBytes = 10 * sizeOf(largest(0));
    const cache = memoryCache(1000, Date.now, maxBytes);
    for (let n = 0; n < 100; n++) cache.set(`https://example.com/${n}`, largest(n), 60);
    let held = 0;
    for (let n = 0; n < 100; n++) {
      const value = cache.get(`https://example.com/${n}`);
      if (value !== undefined) held += sizeOf(value);
    }
    expect(held).toBeLessThanOrEqual(maxBytes);
    expect(held).toBeGreaterThan(maxBytes / 2);
    expect(cache.get("https://example.com/99")).toEqual(largest(99));
    expect(cache.get("https://example.com/0")).toBeUndefined();
  });

  it("keeps a recently read entry over older ones", () => {
    const cache = memoryCache(1000, Date.now, 3 * sizeOf(largest(0)) + 1000);
    for (let n = 0; n < 3; n++) cache.set(`k${n}`, largest(n), 60);
    cache.get("k0");
    cache.set("k3", largest(3), 60);
    expect(cache.get("k0")).toBeDefined();
    expect(cache.get("k1")).toBeUndefined();
  });
});

describe("createUnfurlHandler", () => {
  const handler = () => createUnfurlHandler(options());

  it("answers GET ?url= with JSON", async () => {
    const response = await handler()(new Request(`https://app.example/unfurl?url=${encodeURIComponent(at("/plain"))}`));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.json()).toMatchObject({ provider: "link", title: "Plain" });
  });

  it("answers 400 for a missing or private URL, 405 for other methods", async () => {
    expect((await handler()(new Request("https://app.example/unfurl"))).status).toBe(400);
    const blocked = await handler()(new Request(`https://app.example/unfurl?url=${encodeURIComponent(at("/x", "internal.test"))}`));
    expect(blocked.status).toBe(400);
    expect(await blocked.json()).toEqual({ error: "blocked-address" });
    expect((await handler()(new Request("https://app.example/unfurl", { method: "POST" }))).status).toBe(405);
  });
});
