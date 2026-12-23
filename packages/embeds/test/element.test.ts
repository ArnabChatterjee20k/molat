// @vitest-environment happy-dom
// @vitest-environment-options { "settings": { "disableIframePageLoading": true, "disableJavaScriptFileLoading": true, "disableCSSFileLoading": true, "handleDisabledFileLoadingAsSuccess": true } }
import { createHash } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WIDGET_SIZE_SCRIPT, WIDGET_SIZE_SCRIPT_HASH } from "../src/element.ts";
import { MolatEmbed, defineMolatEmbed, matchEmbed, widgetDocument, x, type EmbedData } from "../src/index.ts";

beforeAll(() => defineMolatEmbed());
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function mount(embed: EmbedData | null, attributes: Record<string, string> = {}): MolatEmbed {
  const element = document.createElement("molat-embed") as MolatEmbed;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (embed !== null) element.embed = embed;
  document.body.append(element);
  return element;
}

const shadow = (element: MolatEmbed) => element.shadowRoot!;
const youtube = () => ({ ...matchEmbed("https://youtu.be/dQw4w9WgXcQ?t=43")!, title: "A video" });

describe("<molat-embed>", () => {
  it("shows a facade button and loads nothing from the provider", () => {
    const element = mount(youtube());
    const button = shadow(element).querySelector("button")!;
    expect(button.type).toBe("button");
    expect(button.getAttribute("aria-label")).toBe("Load YouTube: A video");
    expect(shadow(element).querySelector("iframe")).toBeNull();
    const thumbnail = shadow(element).querySelector("img")!;
    expect(thumbnail.getAttribute("loading")).toBe("lazy");
    expect(thumbnail.getAttribute("alt")).toBe("");
    expect(thumbnail.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("reserves the frame's aspect ratio before anything loads", () => {
    const element = mount(youtube());
    const box = shadow(element).querySelector<HTMLElement>(".frame")!;
    expect(box.style.aspectRatio).toMatch(/^1\.7777/);
    const spotify = mount(matchEmbed("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT"));
    expect(shadow(spotify).querySelector<HTMLElement>(".frame")!.style.height).toBe("152px");
  });

  it("swaps in a sandboxed, lazy iframe on click and moves focus to it", () => {
    const element = mount(youtube());
    shadow(element).querySelector("button")!.click();
    const iframe = shadow(element).querySelector("iframe")!;
    expect(iframe.getAttribute("src")).toBe("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&start=43");
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox");
    expect(iframe.getAttribute("allow")).toContain("encrypted-media");
    expect(iframe.getAttribute("loading")).toBe("lazy");
    expect(iframe.getAttribute("referrerpolicy")).toBe("strict-origin-when-cross-origin");
    expect(iframe.getAttribute("title")).toBe("YouTube: A video");
    expect(shadow(element).querySelector("button")).toBeNull();
    expect(shadow(element).activeElement).toBe(iframe);
  });

  it("renders provider text as text, never as markup", () => {
    const element = mount({ ...youtube(), title: '<img src=x onerror="alert(1)">' });
    expect(shadow(element).querySelector("img[onerror]")).toBeNull();
    expect(shadow(element).querySelector(".caption .title")!.textContent).toBe('<img src=x onerror="alert(1)">');
  });

  it("cleans embeds it is given", () => {
    const element = mount({ provider: "link", id: "", url: "https://example.com/", thumbnail: "javascript:alert(1)", title: "ok" } as EmbedData);
    expect(element.embed?.thumbnail).toBeUndefined();
    expect(mount({ provider: "link", id: "", url: "javascript:alert(1)" } as EmbedData).embed).toBeNull();
  });

  it("shows a post as a static card with author, text, date and link", () => {
    const element = mount({
      ...matchEmbed("https://x.com/Interior/status/463440424141459456")!,
      author: "Someone",
      avatar: "https://pbs.twimg.com/a.jpg",
      description: "Sunsets don't get much better",
      published: "May 5, 2014",
      image: "https://pbs.twimg.com/m.jpg",
      html: "<blockquote>…</blockquote>",
    });
    const card = shadow(element).querySelector<HTMLAnchorElement>("a.card")!;
    expect(card.href).toBe("https://x.com/Interior/status/463440424141459456");
    expect(card.rel).toBe("noopener noreferrer nofollow");
    expect(card.target).toBe("_blank");
    expect(card.querySelector(".author")!.textContent).toBe("Someone");
    expect(card.querySelector(".site")!.textContent).toBe("X");
    expect(card.querySelector(".text")!.textContent).toBe("Sunsets don't get much better");
    expect(card.querySelector(".meta")!.textContent).toBe("May 5, 2014 · x.com");
    expect(card.querySelectorAll("img")).toHaveLength(2);
    expect(shadow(element).querySelector("iframe")).toBeNull();
  });

  it("loads the official widget only when turned on, in an opaque-origin sandbox under a CSP", () => {
    const embed = { ...matchEmbed("https://x.com/Interior/status/463440424141459456")!, html: '<blockquote>Hi</blockquote><script async src="https://platform.x.com/widgets.js"></script><meta http-equiv="refresh" content="0;url=https://elsewhere.test">' };
    const element = mount(embed, { widgets: "" });
    const iframe = shadow(element).querySelector("iframe")!;
    const sandbox = iframe.getAttribute("sandbox")!.split(" ");
    expect(sandbox).toContain("allow-scripts");
    expect(sandbox).not.toContain("allow-same-origin");
    expect(iframe.getAttribute("srcdoc")).toContain(`script-src '${WIDGET_SIZE_SCRIPT_HASH}' https://platform.x.com https://platform.twitter.com`);
    expect(iframe.getAttribute("srcdoc")).toContain("<blockquote>Hi</blockquote>");
    expect(iframe.getAttribute("srcdoc")).not.toContain("elsewhere.test");
  });

  it("builds the Gist widget from the id alone", () => {
    const element = mount(matchEmbed("https://gist.github.com/someone/aa5a315d61ae9438b18d"), { widgets: "" });
    expect(shadow(element).querySelector("iframe")!.getAttribute("srcdoc")).toContain('<script src="https://gist.github.com/someone/aa5a315d61ae9438b18d.js"></script>');
  });

  it("uses the host attribute for providers that need the embedding host", () => {
    const element = mount(matchEmbed("https://www.twitch.tv/monstercat"), { host: "docs.example.com" });
    element.activate();
    expect(shadow(element).querySelector("iframe")!.getAttribute("src")).toBe("https://player.twitch.tv/?channel=monstercat&parent=docs.example.com");
  });

  it("frames a Maps place when given a key (ids with spaces survive cleaning)", () => {
    const element = mount(matchEmbed("https://www.google.com/maps/place/Eiffel+Tower"));
    element.context = { googleMapsKey: "AIzaSyA-abcdefghijklmnopqrstuvwxyz" };
    element.activate();
    expect(shadow(element).querySelector("iframe")?.getAttribute("src")).toBe("https://www.google.com/maps/embed/v1/place?key=AIzaSyA-abcdefghijklmnopqrstuvwxyz&q=Eiffel%20Tower");
  });

  it("loads images only when the shared image policy allows the final URL", () => {
    const element = document.createElement("molat-embed") as MolatEmbed;
    element.imageSource = () => "data:image/svg+xml;base64,PHN2Zz4=";
    element.embed = youtube();
    document.body.append(element);
    expect(shadow(element).querySelector("img")).toBeNull();
    const proxied = document.createElement("molat-embed") as MolatEmbed;
    proxied.imageSource = (url) => `/img?u=${encodeURIComponent(url)}`;
    proxied.embed = youtube();
    expect(shadow(proxied).querySelector("img")!.getAttribute("src")).toBe("/img?u=https%3A%2F%2Fi.ytimg.com%2Fvi%2FdQw4w9WgXcQ%2Fhqdefault.jpg");
  });

  it("takes out an image that fails to load, keeping the rest of the card", () => {
    const element = mount({ provider: "link", id: "", url: "https://news.example/", title: "A story", image: "https://news.example/cover.png", avatar: "https://news.example/me.png" } as EmbedData);
    const [cover, avatar] = Array.from(shadow(element).querySelectorAll("img"));
    cover!.dispatchEvent(new Event("error"));
    expect(shadow(element).querySelectorAll("img")).toEqual(expect.objectContaining({ length: 1 }));
    expect(avatar!.isConnected).toBe(true);
    expect(shadow(element).textContent).toContain("A story");
    const video = mount(youtube());
    shadow(video).querySelector("img")!.dispatchEvent(new Event("error"));
    expect(shadow(video).querySelector("img")).toBeNull();
    expect(shadow(video).querySelector("button")).not.toBeNull();
  });

  it("keeps a playing frame when unfurl data arrives after the click", async () => {
    let answer: (response: Response) => void = () => undefined;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    const element = mount(null, { unfurl: "/api/unfurl", src: "https://youtu.be/dQw4w9WgXcQ" });
    element.activate();
    const playing = shadow(element).querySelector("iframe")!;
    expect(shadow(element).activeElement).toBe(playing);
    answer(new Response(JSON.stringify({ ...matchEmbed("https://youtu.be/dQw4w9WgXcQ"), title: "Late title" })));
    await vi.waitFor(() => expect(element.embed?.title).toBe("Late title"));
    expect(shadow(element).querySelector("iframe")).toBe(playing);
    expect(playing.getAttribute("title")).toBe("YouTube: Late title");
    expect(shadow(element).activeElement).toBe(playing);
  });

  it("keeps a playing frame when an attribute changes but its source doesn't", () => {
    const element = mount(youtube());
    element.activate();
    const playing = shadow(element).querySelector("iframe")!;
    element.setAttribute("widgets", "");
    element.setAttribute("host", "docs.example.com");
    expect(shadow(element).querySelector("iframe")).toBe(playing);
  });

  it("loads no images at all with thumbnails=\"none\"", () => {
    const facade = mount(youtube(), { thumbnails: "none" });
    expect(shadow(facade).querySelector("img")).toBeNull();
    const card = mount({ ...matchEmbed("https://x.com/Interior/status/463440424141459456")!, avatar: "https://pbs.twimg.com/a.jpg", image: "https://pbs.twimg.com/m.jpg" }, { thumbnails: "none" });
    expect(shadow(card).querySelector("img")).toBeNull();
    expect(shadow(card).querySelector("a.card")).not.toBeNull();
  });

  it("matches the src attribute and falls back to a link card", () => {
    const element = mount(null, { src: "https://vimeo.com/76979871" });
    expect(element.embed).toMatchObject({ provider: "vimeo", id: "76979871" });
    const link = mount(null, { src: "https://example.com/article" });
    expect(shadow(link).querySelector<HTMLAnchorElement>("a.card")!.href).toBe("https://example.com/article");
  });

  it("fills the card from the unfurl endpoint", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ provider: "link", id: "", url: "https://example.com/article", title: "Fetched title" }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const element = mount(null, { unfurl: "/api/unfurl", src: "https://example.com/article" });
    await vi.waitFor(() => expect(shadow(element).querySelector(".card .title")?.textContent).toBe("Fetched title"));
    expect(fetchMock).toHaveBeenCalledWith("/api/unfurl?url=https%3A%2F%2Fexample.com%2Farticle", expect.objectContaining({ credentials: "same-origin" }));
  });

  it("sends the headers unfurlHeaders gives, such as a bearer token, with each unfurl request", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ provider: "link", id: "", url: "https://example.com/article", title: "Fetched title" })));
    vi.stubGlobal("fetch", fetchMock);
    const element = document.createElement("molat-embed") as MolatEmbed;
    element.unfurlHeaders = async () => ({ authorization: "Bearer token-1", accept: "text/html" });
    element.setAttribute("unfurl", "/unfurl?doc=doc-1");
    element.setAttribute("src", "https://example.com/article");
    document.body.append(element);
    await vi.waitFor(() => expect(shadow(element).querySelector(".card .title")?.textContent).toBe("Fetched title"));
    expect(fetchMock).toHaveBeenCalledWith("/unfurl?doc=doc-1&url=https%3A%2F%2Fexample.com%2Farticle", {
      credentials: "same-origin",
      headers: { authorization: "Bearer token-1", accept: "application/json" },
    });
  });

  it("keeps the link card when unfurlHeaders throws", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const element = document.createElement("molat-embed") as MolatEmbed;
    element.unfurlHeaders = () => {
      throw new Error("signed out");
    };
    element.setAttribute("unfurl", "/unfurl?doc=doc-1");
    element.setAttribute("src", "https://example.com/article");
    document.body.append(element);
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(shadow(element).querySelector("a.card")?.getAttribute("href")).toBe("https://example.com/article");
  });

  it("never sends the link fragment to the unfurl endpoint, and keeps it in the card link", async () => {
    const url = "https://excalidraw.com/#json=abcDEF12345,secretKEY";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ provider: "excalidraw", id: "json:abcDEF12345", url: "https://excalidraw.com/", title: "Excalidraw" })));
    vi.stubGlobal("fetch", fetchMock);
    const element = mount(null, { unfurl: "/api/unfurl", src: url });
    await vi.waitFor(() => expect(shadow(element).querySelector(".card .title")?.textContent).toBe("Excalidraw"));
    expect(fetchMock).toHaveBeenCalledWith("/api/unfurl?url=https%3A%2F%2Fexcalidraw.com%2F", expect.anything());
    expect(shadow(element).querySelector<HTMLAnchorElement>("a.card")!.href).toBe(url);
  });

  it("animates only transform and opacity, gates hover, and honors reduced motion", () => {
    const css = shadow(mount(youtube())).querySelector("style")!.textContent!;
    expect(css).not.toMatch(/transition:\s*all/);
    for (const transition of css.match(/transition:[^;]+/g) ?? []) {
      for (const part of transition.replace("transition:", "").split(",")) expect(part.trim().split(" ")[0]).toMatch(/^(transform|opacity)$/);
    }
    expect(css).toContain("@media (hover: hover) and (pointer: fine)");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
  });
});

describe("<molat-embed> retrying a refused unfurl", () => {
  const src = "https://example.com/article";
  const card = () => Response.json({ provider: "link", id: "", url: src, title: "The article" });
  const refusal = (status: number, headers: Record<string, string> = {}) => new Response("{}", { status, headers });
  /** Answers each request with the next of `answers`, then with the card. */
  function serve(...answers: Response[]) {
    const fetchMock = vi.fn(async (_url: string) => answers.shift() ?? card());
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const mountLink = () => mount(null, { unfurl: "/api/unfurl", src });
  /** The most a retry is spread past the delay it was given. */
  const spread = 2_000;

  beforeEach(() => vi.useFakeTimers({ now: Date.parse("Wed, 21 Oct 2026 07:28:00 GMT") }));
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([429, 503])("fills the card once the Retry-After of a %i has passed, and not before", async (status) => {
    const fetchMock = serve(refusal(status, { "retry-after": "3" }));
    const element = mountLink();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(shadow(element).textContent).not.toContain("The article");
    await vi.advanceTimersByTimeAsync(spread + 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
    expect(shadow(element).textContent).toContain("The article");
  });

  it("asks unfurlHeaders again for the retry, so a refreshed token is used", async () => {
    const fetchMock = serve(refusal(429, { "retry-after": "1" }));
    let asked = 0;
    const element = document.createElement("molat-embed") as MolatEmbed;
    element.unfurlHeaders = async () => ({ authorization: `Bearer ${++asked}` });
    element.setAttribute("unfurl", "/api/unfurl");
    element.setAttribute("src", src);
    document.body.append(element);
    await vi.advanceTimersByTimeAsync(1_000 + spread);
    expect(fetchMock.mock.calls.map((call) => (call as unknown as [string, { headers: Record<string, string> }])[1].headers.authorization)).toEqual(["Bearer 1", "Bearer 2"]);
  });

  it("retries once only, even when the retry is refused too", async () => {
    const fetchMock = serve(refusal(429, { "retry-after": "1" }), refusal(429, { "retry-after": "1" }));
    mountLink();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([400, 401, 404, 500, 502, 504])("doesn't retry a %i", async (status) => {
    const fetchMock = serve(refusal(status, { "retry-after": "1" }));
    mountLink();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("doesn't retry a request that never got an answer", async () => {
    const fetchMock = vi.fn(async () => Promise.reject(new TypeError("offline")));
    vi.stubGlobal("fetch", fetchMock);
    mountLink();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["none", undefined],
    ["empty", ""],
    ["over a minute", "61"],
    ["negative", "-1"],
    ["fractional", "1.5"],
    ["exponent", "1e1"],
    ["hexadecimal", "0x5"],
    ["Infinity", "Infinity"],
    ["two values", "1, 5"],
    ["words", "soon"],
    ["a year", "2026"],
    ["an ISO date", "2026-10-21T07:28:05Z"],
    ["a date that doesn't exist", "Wed, 21 Foo 2026 07:28:05 GMT"],
    ["a date over a minute away", "Wed, 21 Oct 2026 07:29:01 GMT"],
    ["300,000 digits", "9".repeat(300_000)],
    ["300,000 digits and a letter", "9".repeat(300_000) + "x"],
  ])("doesn't retry with a Retry-After that is %s", async (_name, value) => {
    const fetchMock = serve(refusal(429, value === undefined ? {} : { "retry-after": value }));
    mountLink();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads a Retry-After of zero, of exactly a minute, and as a date, now or past", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    for (const [value, delay] of [
      ["0", 0],
      ["60", 60_000],
      ["Wed, 21 Oct 2026 07:28:05 GMT", 5_000],
      ["Tue, 20 Oct 2026 07:28:00 GMT", 0],
    ] as const) {
      vi.setSystemTime(Date.parse("Wed, 21 Oct 2026 07:28:00 GMT"));
      const fetchMock = serve(refusal(503, { "retry-after": value }));
      const element = mountLink();
      if (delay > 0) await vi.advanceTimersByTimeAsync(delay - 1);
      if (delay > 0) expect(fetchMock, value).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock, value).toHaveBeenCalledTimes(2);
      element.remove();
    }
  });

  it("measures a date from the server's own clock when it sends one", async () => {
    // The server's clock is an hour behind the reader's.
    const fetchMock = serve(refusal(503, { date: "Wed, 21 Oct 2026 06:28:00 GMT", "retry-after": "Wed, 21 Oct 2026 06:28:10 GMT" }));
    mountLink();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(spread + 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("spreads the retries of a page whose embeds were all told the same delay", async () => {
    let draw = 0;
    vi.spyOn(Math, "random").mockImplementation(() => (draw++ % 40) / 40);
    const times: number[] = [];
    const start = Date.now();
    vi.stubGlobal("fetch", async () => {
      times.push(Date.now() - start);
      return times.length <= 40 ? refusal(429, { "retry-after": "1" }) : card();
    });
    for (let n = 0; n < 40; n++) mountLink();
    await vi.advanceTimersByTimeAsync(1_000 + spread);
    const retries = times.slice(40);
    expect(retries).toHaveLength(40);
    expect(Math.min(...retries)).toBeGreaterThanOrEqual(1_000);
    // Every 100 ms of the spread gets two, not all forty at once.
    for (let from = 1_000; from < 1_000 + spread; from += 100) expect(retries.filter((time) => time >= from && time < from + 100)).toHaveLength(2);
  });

  it("drops the retry when src or the embed changes, or the element leaves the page", async () => {
    const changes: Record<string, (element: MolatEmbed) => void> = {
      src: (element) => element.setAttribute("src", "https://example.com/other"),
      embed: (element) => (element.embed = { provider: "link", id: "", url: "https://example.com/stored", title: "Stored" }),
      "no unfurl": (element) => element.removeAttribute("unfurl"),
      disconnect: (element) => element.remove(),
    };
    for (const [name, change] of Object.entries(changes)) {
      const fetchMock = serve(refusal(429, { "retry-after": "5" }));
      const element = mountLink();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(vi.getTimerCount(), name).toBe(1);
      change(element);
      expect(vi.getTimerCount(), name).toBe(0);
      await vi.advanceTimersByTimeAsync(600_000);
      // Only a changed src asks again, and only for the new page.
      expect(fetchMock.mock.calls.slice(1).map((call) => call[0]), name).toEqual(name === "src" ? ["/api/unfurl?url=https%3A%2F%2Fexample.com%2Fother"] : []);
      element.remove();
    }
  });

  it("starts no retry when the refusal arrives after src changed or the element left the page", async () => {
    for (const change of [(element: MolatEmbed) => element.setAttribute("src", "https://example.com/other"), (element: MolatEmbed) => element.remove()]) {
      let refuse: (response: Response) => void = () => {};
      const fetchMock = vi.fn((url: string) => (url.endsWith("article") ? new Promise<Response>((resolve) => (refuse = resolve)) : Promise.resolve(card())));
      vi.stubGlobal("fetch", fetchMock);
      const element = mountLink();
      change(element);
      refuse(refusal(429, { "retry-after": "1" }));
      await vi.advanceTimersByTimeAsync(600_000);
      expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("article"))).toHaveLength(1);
      element.remove();
    }
  });

  it("starts no timer when the refusal arrives after unfurl was removed", async () => {
    let refuse: (response: Response) => void = () => {};
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => (refuse = resolve)));
    vi.stubGlobal("fetch", fetchMock);
    const element = mountLink();
    element.removeAttribute("unfurl");
    refuse(refusal(429, { "retry-after": "5" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("moves keyboard focus to the new link when the retry fills the card in, and takes none otherwise", async () => {
    serve(refusal(429, { "retry-after": "1" }));
    const element = mountLink();
    await vi.advanceTimersByTimeAsync(0);
    const link = shadow(element).querySelector("a")!;
    link.focus();
    await vi.advanceTimersByTimeAsync(1_000 + spread);
    const filled = shadow(element).querySelector("a")!;
    expect(filled.textContent).toContain("The article");
    expect(filled).not.toBe(link);
    expect(shadow(element).activeElement).toBe(filled);
    element.remove();

    serve(refusal(429, { "retry-after": "1" }));
    const unfocused = mountLink();
    await vi.advanceTimersByTimeAsync(1_000 + spread);
    expect(shadow(unfocused).textContent).toContain("The article");
    expect(shadow(unfocused).activeElement).toBeNull();
  });

  it("sends nothing for an element that leaves the page while its headers are awaited", async () => {
    const fetchMock = serve();
    const element = document.createElement("molat-embed") as MolatEmbed;
    element.unfurlHeaders = () => new Promise((resolve) => setTimeout(() => resolve({}), 100));
    element.setAttribute("unfurl", "/api/unfurl");
    element.setAttribute("src", src);
    document.body.append(element);
    element.remove();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("widgetDocument", () => {
  it("starts with a CSP that denies everything the provider doesn't need", () => {
    const html = widgetDocument("<p>hi</p>", x)!;
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<p>hi</p>"));
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("form-action 'none'");
  });

  it("allows its size script by hash, placed in the head where unclosed markup can't swallow it", () => {
    expect(WIDGET_SIZE_SCRIPT_HASH).toBe(`sha256-${createHash("sha256").update(WIDGET_SIZE_SCRIPT).digest("base64")}`);
    const html = widgetDocument("<textarea><p>hi", x)!;
    expect(html.indexOf(`<script>${WIDGET_SIZE_SCRIPT}</script>`)).toBeGreaterThan(html.indexOf("Content-Security-Policy"));
    expect(html.indexOf(`<script>${WIDGET_SIZE_SCRIPT}</script>`)).toBeLessThan(html.indexOf("<body>"));
    // A widget with no scripts of its own still runs only the size script, never 'none' beside a hash.
    const scriptless = widgetDocument("<p>hi</p>", { ...x, widget: { scriptSrc: [], frameSrc: [] } })!;
    expect(scriptless).toContain(`script-src '${WIDGET_SIZE_SCRIPT_HASH}';`);
  });
});

describe("<molat-embed> widget height", () => {
  const post = (n: number, extra: Partial<EmbedData> = {}) =>
    ({ ...matchEmbed(`https://x.com/someone/status/${1000 + n}`)!, html: "<blockquote>Hi</blockquote>", ...extra }) as EmbedData;
  const frameOf = (element: MolatEmbed) => shadow(element).querySelector("iframe")!;
  const boxOf = (element: MolatEmbed) => shadow(element).querySelector<HTMLElement>(".frame")!;
  const send = (source: MessageEventSource | null, data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, source }));

  it("takes the height its own frame reports, with no transition, and says so", () => {
    const element = mount(post(1), { widgets: "" });
    expect(boxOf(element).style.height).toBe("560px");
    const heights: number[] = [];
    element.addEventListener("molat-embed-resize", (event) => heights.push((event as CustomEvent<{ height: number }>).detail.height));
    send(frameOf(element).contentWindow, { type: "molat-embed-size", height: 731.2 });
    expect(boxOf(element).style.height).toBe("732px");
    expect(getComputedStyle(boxOf(element)).transitionProperty).not.toContain("height");
    send(frameOf(element).contentWindow, { type: "molat-embed-size", height: 732 });
    expect(heights).toEqual([732]);
  });

  it("ignores messages from the page, from other frames, and malformed ones", () => {
    const element = mount(post(2), { widgets: "" });
    const other = mount(post(3), { widgets: "" });
    send(window, { type: "molat-embed-size", height: 300 });
    send(null, { type: "molat-embed-size", height: 300 });
    send(frameOf(other).contentWindow, { type: "molat-embed-size", height: 300 });
    for (const data of [null, "300", { type: "other", height: 300 }, { type: "molat-embed-size", height: "300" }, { type: "molat-embed-size", height: Number.NaN }, { type: "molat-embed-size", height: Infinity }]) {
      send(frameOf(element).contentWindow, data);
    }
    expect(boxOf(element).style.height).toBe("560px");
    expect(boxOf(other).style.height).toBe("300px");
  });

  it("keeps a reported height within bounds", () => {
    const element = mount(post(4), { widgets: "" });
    send(frameOf(element).contentWindow, { type: "molat-embed-size", height: 1e9 });
    expect(boxOf(element).style.height).toBe("4000px");
    send(frameOf(element).contentWindow, { type: "molat-embed-size", height: -5 });
    expect(boxOf(element).style.height).toBe("80px");
  });

  it("starts at the stored height, else at the last height seen for the URL, so loading shifts nothing", () => {
    const first = mount(post(5), { widgets: "" });
    send(frameOf(first).contentWindow, { type: "molat-embed-size", height: 410 });
    expect(boxOf(mount(post(5), { widgets: "" })).style.height).toBe("410px");
    expect(boxOf(mount(post(5, { height: 390 }), { widgets: "" })).style.height).toBe("390px");
    expect(boxOf(mount(post(6), { widgets: "" })).style.height).toBe("560px");
  });

  it("stops listening once removed from the page, so a removed element isn't kept alive by the window", () => {
    // A detached frame has no window, so a message can't show the listener is gone: watch the window's listeners.
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const element = mount(post(7), { widgets: "" });
    element.remove();
    const listener = added.mock.calls.find(([type]) => type === "message")?.[1];
    const releases = removed.mock.calls.filter(([type, handler]) => type === "message" && handler === listener);
    added.mockRestore();
    removed.mockRestore();
    expect(listener).toBeTypeOf("function");
    expect(releases).toHaveLength(1);
  });
});

describe("<molat-embed> with a block it can't render", () => {
  it("shows the link card for a stored id that is half an emoji", () => {
    vi.stubGlobal("reportError", vi.fn());
    const element = document.createElement("molat-embed") as MolatEmbed;
    element.context = { googleMapsKey: "AIzaSyA-abcdefghijklmnopqrstuvwxyz" };
    document.body.append(element);
    expect(() => {
      element.embed = { provider: "google-maps", kind: "place", id: `${"a".repeat(199)}\uD83D`, url: "https://www.google.com/maps/place/x" };
    }).not.toThrow();
    expect(shadow(element).querySelector("a.card")?.getAttribute("href")).toBe("https://www.google.com/maps/place/x");
  });

  const throwingMatch = { name: "broken-match", label: "Broken", hosts: ["broken.test"], match: () => { throw new TypeError("bad match"); }, csp: { frame: [], img: [] }, docs: [] };

  it("shows the link card when a provider's match() throws from setAttribute(\"src\")", () => {
    vi.stubGlobal("reportError", vi.fn());
    const element = document.createElement("molat-embed") as MolatEmbed;
    element.providers = [throwingMatch];
    document.body.append(element);
    expect(() => element.setAttribute("src", "https://broken.test/1")).not.toThrow();
    expect(shadow(element).querySelector("a.card")?.getAttribute("href")).toBe("https://broken.test/1");
  });

  it("reports each caught error once, after the call returns, through reportError and a bubbling molat-embed-error event", async () => {
    const reportError = vi.fn();
    vi.stubGlobal("reportError", reportError);
    const events: CustomEvent[] = [];
    const listener = (event: Event) => events.push(event as CustomEvent);
    document.body.addEventListener("molat-embed-error", listener);
    try {
      const element = document.createElement("molat-embed") as MolatEmbed;
      element.providers = [throwingMatch];
      document.body.append(element);
      element.setAttribute("src", "https://broken.test/1");
      expect(reportError).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);
      await Promise.resolve();
      expect(reportError).toHaveBeenCalledTimes(1);
      expect((reportError.mock.calls[0]![0] as Error).message).toBe("bad match");
      expect(events).toHaveLength(1);
      expect(events[0]!.bubbles).toBe(true);
      expect(events[0]!.detail).toEqual({ error: reportError.mock.calls[0]![0], src: "https://broken.test/1" });

      // A frame() that throws, and an imageSource that throws inside the fallback card too, is one failure per render.
      const drawing = document.createElement("molat-embed") as MolatEmbed;
      drawing.providers = [{ name: "broken", label: "Broken", hosts: ["broken.test"], match: () => ({ id: "1" }), frame: () => { throw new TypeError("bad frame"); }, csp: { frame: [], img: [] }, docs: [] }];
      drawing.imageSource = () => { throw new TypeError("bad image"); };
      document.body.append(drawing);
      reportError.mockClear();
      events.length = 0;
      drawing.embed = { provider: "broken", id: "1", url: "https://broken.test/1", thumbnail: "https://broken.test/1.png" };
      await Promise.resolve();
      expect(reportError).toHaveBeenCalledTimes(1);
      expect((reportError.mock.calls[0]![0] as Error).message).toBe("bad frame");
      expect(events.map((event) => (event.detail as { src: string }).src)).toEqual(["https://broken.test/1"]);
      expect(shadow(drawing).querySelector("a.card")?.textContent).toBe("https://broken.test/1");
    } finally {
      document.body.removeEventListener("molat-embed-error", listener);
    }
  });

  it("logs with console.error when reportError is missing, and never throws", async () => {
    vi.stubGlobal("reportError", undefined);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const element = document.createElement("molat-embed") as MolatEmbed;
      element.providers = [throwingMatch];
      expect(() => element.setAttribute("src", "https://broken.test/1")).not.toThrow();
      await Promise.resolve();
      expect(log).toHaveBeenCalledTimes(1);
      expect((log.mock.calls[0]![0] as Error).message).toBe("bad match");
    } finally {
      log.mockRestore();
    }
  });

  it("reports a failing embed once even when an error listener re-applies it", async () => {
    const reportError = vi.fn();
    vi.stubGlobal("reportError", reportError);
    const element = document.createElement("molat-embed") as MolatEmbed;
    element.providers = [{ name: "broken", label: "Broken", hosts: ["broken.test"], match: () => ({ id: "1" }), frame: () => { throw new TypeError("bad frame"); }, csp: { frame: [], img: [] }, docs: [] }];
    document.body.append(element);
    let events = 0;
    // An editor re-syncing from its store does this.
    element.addEventListener("molat-embed-error", () => {
      events++;
      element.embed = element.embed;
    });
    expect(() => {
      element.embed = { provider: "broken", id: "1", url: "https://broken.test/1" };
    }).not.toThrow();
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    expect(events).toBe(1);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(shadow(element).querySelector("a.card")?.getAttribute("href")).toBe("https://broken.test/1");

    // A different failing value is a new failure.
    element.embed = { provider: "broken", id: "2", url: "https://broken.test/2" };
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    expect(events).toBe(2);
  });

  it("shows the link card when a provider throws, from the setter and both callbacks", () => {
    vi.stubGlobal("reportError", vi.fn());
    const throwing = { name: "broken", label: "Broken", hosts: ["broken.test"], match: () => ({ id: "1" }), frame: () => { throw new TypeError("bad"); }, csp: { frame: [], img: [] }, docs: [] };
    const element = document.createElement("molat-embed") as MolatEmbed;
    element.providers = [throwing];
    expect(() => {
      element.embed = { provider: "broken", id: "1", url: "https://broken.test/1" };
    }).not.toThrow();
    expect(() => document.body.append(element)).not.toThrow();
    expect(() => element.setAttribute("host", "example.com")).not.toThrow();
    expect(() => element.activate()).not.toThrow();
    expect(shadow(element).querySelector("a.card")?.getAttribute("href")).toBe("https://broken.test/1");
    expect(shadow(element).querySelector("iframe")).toBeNull();
  });
});
