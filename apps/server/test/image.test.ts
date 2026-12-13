import { UnfurlError, type ImageFetchOptions, type PublicImage } from "@molat/embeds/server";
import { describe, expect, it, vi } from "vitest";
import { createImageRoute, defaultImageLimits, renderImageMetrics, type ImageLimits, type ImageRequest, type ImageRouteOptions } from "../src/image.ts";

const roomy: ImageLimits = { ...defaultImageLimits, addressRate: { perSecond: 1, burst: 100 }, maxConcurrent: 4, maxQueued: 4 };
const thumbnail = "https://i.ytimg.com/vi/abc/hqdefault.jpg";
const cardImage = "https://news.example/cover.png";

/** A tiny PNG-looking image named after its URL, so tests can tell answers apart. */
const imageFor = (url: URL): PublicImage => ({ contentType: "image/png", width: 1, height: 1, bytes: new TextEncoder().encode(url.href) });

function setup(overrides: Partial<ImageRouteOptions> = {}) {
  let clock = 0;
  const fetched: string[] = [];
  const fetchImage = vi.fn(async (url: URL, _options: ImageFetchOptions) => {
    fetched.push(url.href);
    return imageFor(url);
  });
  const route = createImageRoute({ limits: roomy, fetchImage, now: () => clock, ...overrides });
  const ask = (url: string, request: Partial<ImageRequest> = {}, signal?: AbortSignal) =>
    route.handle({ method: "GET", url: `/image?url=${encodeURIComponent(url)}`, address: "203.0.113.7", ...request }, signal);
  return { route, ask, fetched, fetchImage, advance: (ms: number) => (clock += ms) };
}

/** A fetcher whose fetches settle only when released, or when their signal aborts (unless `isAbortable` is false). */
function heldFetches(isAbortable = true) {
  const held: Array<{ url: string; signal: AbortSignal | undefined; release: () => void; fail: (error: unknown) => void }> = [];
  const fetchImage = vi.fn(
    (url: URL, options: ImageFetchOptions) =>
      new Promise<PublicImage>((resolve, reject) => {
        held.push({ url: url.href, signal: options.signal, release: () => resolve(imageFor(url)), fail: reject });
        if (isAbortable) options.signal?.addEventListener("abort", () => reject(new UnfurlError("timeout")));
      }),
  );
  return { fetchImage, held };
}

const text = (body: Uint8Array) => new TextDecoder().decode(body);

describe("GET /image", () => {
  it("serves an image from a provider's image host with headers that keep it inert", async () => {
    const { ask } = setup();
    const answer = await ask(thumbnail);
    expect(answer.status).toBe(200);
    expect(text(answer.body)).toBe(thumbnail);
    expect(answer.headers).toEqual({
      "content-type": "image/png",
      "content-length": String(thumbnail.length),
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "referrer-policy": "no-referrer",
    });
  });

  it("refuses images nobody has unfurled, before fetching anything", async () => {
    const { ask, fetched } = setup();
    const answer = await ask(cardImage);
    expect(answer.status).toBe(404);
    expect(JSON.parse(text(answer.body))).toEqual({ error: "unknown-image" });
    // A provider host over http is not the declared host; another port is not a URL the proxy fetches at all.
    expect((await ask("http://i.ytimg.com/vi/abc/hqdefault.jpg")).status).toBe(404);
    expect((await ask("https://i.ytimg.com:8443/vi/abc/hqdefault.jpg")).status).toBe(400);
    expect(fetched).toEqual([]);
  });

  it("serves the images of an /unfurl answer until they expire", async () => {
    const { route, ask, advance } = setup({ cacheSeconds: 60 });
    route.allow({ provider: "link", id: "", url: "https://news.example/story", image: cardImage, thumbnail: "javascript:alert(1)" });
    expect((await ask(cardImage)).status).toBe(200);
    expect((await ask("javascript:alert(1)")).status).toBe(400);
    advance(61_000);
    expect((await ask(cardImage)).status).toBe(404);
  });

  it("forgets the oldest allowed images past maxAllowed", async () => {
    const { route, ask } = setup({ maxAllowed: 2 });
    for (const n of [1, 2, 3]) route.allow({ provider: "link", id: "", url: "https://news.example/", image: `https://news.example/${n}.png` });
    expect((await ask("https://news.example/1.png")).status).toBe(404);
    expect((await ask("https://news.example/3.png")).status).toBe(200);
  });

  it("forgets the oldest allowed images past maxAllowedBytes", async () => {
    // Each URL is 1,000 characters, 2,000 bytes as UTF-16: three fit in 6,000 bytes, four don't.
    const long = (n: number) => `https://news.example/${n}/${"x".repeat(1000 - 23)}`;
    const { route, ask } = setup({ maxAllowedBytes: 6000 });
    for (const n of [1, 2, 3, 4]) route.allow({ provider: "link", id: "", url: "https://news.example/", image: long(n) });
    expect((await ask(long(1))).status).toBe(404);
    for (const n of [2, 3, 4]) expect((await ask(long(n))).status).toBe(200);
  });

  it("needs GET and an http(s) URL", async () => {
    const { ask } = setup();
    expect((await ask(thumbnail, { method: "POST" })).status).toBe(405);
    expect((await ask("data:image/png;base64,AAAA")).status).toBe(400);
    expect((await ask("")).status).toBe(400);
  });

  it("answers repeats from the cache, without fetching or spending budget", async () => {
    const { ask, fetched } = setup({ limits: { ...roomy, addressRate: { perSecond: 1, burst: 1 } } });
    expect((await ask(thumbnail)).status).toBe(200);
    const again = await ask(thumbnail);
    expect(again.status).toBe(200);
    expect(fetched).toEqual([thumbnail]);
    expect((await ask("https://i.ytimg.com/vi/other/hqdefault.jpg")).status).toBe(429);
  });

  it("keeps at most cacheBytes of images, dropping the least recently used", async () => {
    const { ask, fetched } = setup({ limits: { ...roomy, cacheBytes: thumbnail.length * 2 } });
    const other = "https://i.ytimg.com/vi/abd/hqdefault.jpg";
    const third = "https://i.ytimg.com/vi/abe/hqdefault.jpg";
    await ask(thumbnail);
    await ask(other);
    await ask(thumbnail);
    await ask(third);
    await ask(thumbnail);
    await ask(other);
    expect(fetched).toEqual([thumbnail, other, third, other]);
  });

  it("makes callers for an image already being fetched wait for that fetch", async () => {
    const { fetchImage, held } = heldFetches();
    const { ask } = setup({ fetchImage });
    const first = ask(thumbnail);
    const second = ask(thumbnail, { address: "198.51.100.2" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    held[0]!.release();
    expect((await Promise.all([first, second])).map((answer) => answer.status)).toEqual([200, 200]);
    expect(fetchImage).toHaveBeenCalledTimes(1);
  });

  it("limits each address with 429 and Retry-After, with an IPv6 /64 as one address", async () => {
    const { ask } = setup({ limits: { ...roomy, addressRate: { perSecond: 0.5, burst: 2 } } });
    expect((await ask("https://i.ytimg.com/vi/1/a.jpg", { address: "2001:db8:1:2::1" })).status).toBe(200);
    expect((await ask("https://i.ytimg.com/vi/2/a.jpg", { address: "2001:db8:1:2::ffff" })).status).toBe(200);
    const limited = await ask("https://i.ytimg.com/vi/3/a.jpg", { address: "2001:db8:1:2:3::9" });
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBe("2");
    expect((await ask("https://i.ytimg.com/vi/3/a.jpg", { address: "2001:db8:1:3::1" })).status).toBe(200);
  });

  it("refuses work past the per-address cap with 429, spending no budget", async () => {
    const { fetchImage, held } = heldFetches();
    const { ask } = setup({ fetchImage, limits: { ...roomy, maxInProgressPerAddress: 2, addressRate: { perSecond: 1, burst: 3 } } });
    const work = [ask("https://i.ytimg.com/vi/1/a.jpg"), ask("https://i.ytimg.com/vi/2/a.jpg")];
    await vi.waitFor(() => expect(held).toHaveLength(2));
    const crowded = await ask("https://i.ytimg.com/vi/3/a.jpg");
    expect(crowded.status).toBe(429);
    expect(JSON.parse(text(crowded.body))).toEqual({ error: "too-many-in-progress" });
    for (const fetch of held) fetch.release();
    await Promise.all(work);
    // The refused request spent nothing: one token is left.
    const third = ask("https://i.ytimg.com/vi/3/a.jpg");
    await vi.waitFor(() => expect(held).toHaveLength(3));
    held[2]!.release();
    expect((await third).status).toBe(200);
    expect((await ask("https://i.ytimg.com/vi/4/a.jpg")).status).toBe(429);
  });

  it("runs at most maxConcurrent fetches, queues maxQueued, and answers 503 past that", async () => {
    const { fetchImage, held } = heldFetches();
    const { ask } = setup({ fetchImage, limits: { ...roomy, maxConcurrent: 1, maxRunningPerAddress: 1, maxQueued: 1 } });
    const first = ask("https://i.ytimg.com/vi/1/a.jpg");
    const second = ask("https://i.ytimg.com/vi/2/a.jpg");
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const busy = await ask("https://i.ytimg.com/vi/3/a.jpg");
    expect(busy.status).toBe(503);
    expect(busy.headers["retry-after"]).toBe("1");
    held[0]!.release();
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[1]!.release();
    expect((await Promise.all([first, second])).map((answer) => answer.status)).toEqual([200, 200]);
  });

  it("serves a fresh address while another fills the queue, refusing that address's newest request instead", async () => {
    const { fetchImage, held } = heldFetches();
    const { ask } = setup({ fetchImage, limits: { ...roomy, maxConcurrent: 1, maxRunningPerAddress: 1, maxQueued: 2 } });
    const crowd = [1, 2, 3].map((n) => ask(`https://i.ytimg.com/vi/${n}/a.jpg`));
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const fresh = ask("https://i.ytimg.com/vi/fresh/a.jpg", { address: "198.51.100.2" });
    expect((await crowd[2]!).status).toBe(503);
    let released = 0;
    while (!held.some((fetch) => fetch.url.includes("/fresh/"))) {
      held[released++]!.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    for (const fetch of held) fetch.release();
    expect((await fresh).status).toBe(200);
  });

  it("answers 503 to work that waited past the queue deadline, without running it", async () => {
    // The running fetch ignores its deadline, so the slot stays taken.
    const { fetchImage, held } = heldFetches(false);
    const { ask } = setup({ fetchImage, limits: { ...roomy, maxConcurrent: 1, queueTimeoutMs: 50 } });
    void ask("https://i.ytimg.com/vi/1/a.jpg");
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const late = await ask("https://i.ytimg.com/vi/2/a.jpg");
    expect(late.status).toBe(503);
    expect(held).toHaveLength(1);
  });

  it("drops queued work whose caller has gone, and aborts a fetch nobody waits for", async () => {
    const { fetchImage, held } = heldFetches();
    const { ask, route } = setup({ fetchImage, limits: { ...roomy, maxConcurrent: 1 } });
    const running = new AbortController();
    const queued = new AbortController();
    const first = ask("https://i.ytimg.com/vi/1/a.jpg", {}, running.signal);
    const second = ask("https://i.ytimg.com/vi/2/a.jpg", {}, queued.signal);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    queued.abort();
    expect((await second).status).toBe(499);
    running.abort();
    expect((await first).status).toBe(499);
    expect(held[0]!.signal?.aborted).toBe(true);
    expect(held).toHaveLength(1);
    expect(route.results.get("cancelled")).toBe(2);
  });

  it("keeps a fetch going while another caller still waits for it", async () => {
    const { fetchImage, held } = heldFetches();
    const { ask } = setup({ fetchImage });
    const leaving = new AbortController();
    const first = ask(thumbnail, {}, leaving.signal);
    const second = ask(thumbnail, { address: "198.51.100.2" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    leaving.abort();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(held[0]!.signal?.aborted).toBe(false);
    held[0]!.release();
    expect((await second).status).toBe(200);
    // The image arrived after all; the server skips writing it to the closed response.
    expect((await first).status).toBe(200);
  });

  it("passes fetch errors on with their status, and doesn't cache them", async () => {
    const statuses: Array<[string, number]> = [
      ["unsupported-content", 415],
      ["too-large", 413],
      ["blocked-address", 400],
      ["blocked-redirect", 404],
      ["timeout", 504],
      ["upstream-status", 502],
    ];
    for (const [code, status] of statuses) {
      const fetchImage = vi.fn(async (): Promise<PublicImage> => {
        throw new UnfurlError(code as never, "no");
      });
      const { ask } = setup({ fetchImage });
      const answer = await ask(thumbnail);
      expect([code, answer.status]).toEqual([code, status]);
      expect(JSON.parse(text(answer.body))).toEqual({ error: code });
      await ask(thumbnail);
      expect(fetchImage).toHaveBeenCalledTimes(2);
    }
  });

  it("passes the byte and pixel caps to the fetch", async () => {
    const { ask, fetchImage } = setup({ limits: { ...roomy, maxBytes: 1234, maxPixels: 5678 } });
    await ask(thumbnail);
    expect(fetchImage.mock.calls[0]![1]).toMatchObject({ maxBytes: 1234, maxPixels: 5678 });
  });

  it("keeps provider-host fetches on the provider image hosts, and lets /unfurl images redirect anywhere", async () => {
    const { route, ask, fetchImage } = setup();
    await ask(thumbnail);
    const follows = fetchImage.mock.calls[0]![1].followsRedirect;
    expect(follows).toBeTypeOf("function");
    expect(follows!(new URL("https://i.ytimg.com/vi/xyz/maxresdefault.jpg"))).toBe(true);
    expect(follows!(new URL("https://elsewhere.example/photo.png"))).toBe(false);
    expect(follows!(new URL("http://i.ytimg.com/vi/abc/hqdefault.jpg"))).toBe(false);
    route.allow({ provider: "link", id: "", url: "https://news.example/story", image: cardImage });
    await ask(cardImage);
    expect(fetchImage.mock.calls[1]![1].followsRedirect).toBeUndefined();
  });

  it("counts how each request ended, for /metrics", async () => {
    const { route, ask } = setup();
    await ask(thumbnail);
    await ask(thumbnail);
    await ask(cardImage);
    const metrics = renderImageMetrics(route.results);
    expect(metrics).toContain('molat_image_requests_total{result="fetched"} 1');
    expect(metrics).toContain('molat_image_requests_total{result="cached"} 1');
    expect(metrics).toContain('molat_image_requests_total{result="unknown"} 1');
  });
});
