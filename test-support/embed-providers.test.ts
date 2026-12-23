// The live check of embed providers (#76), against made-up answers. Nothing here uses the network.
import { defaultProviders, embedFrame, matchEmbed, youtube, x, gist, excalidraw, type EmbedProvider } from "@molat/embeds";
import { UnfurlError, type PublicResponse } from "@molat/embeds/server";
import { describe, expect, it } from "vitest";
import { checkProvider, checkProviders, exitCodeFor, tableOf, type ProviderReport, type PublicFetch } from "./embed-providers/check.ts";
import { sampleLinks } from "./embed-providers/samples.ts";
import { timeBudgetMs, timeFastestComputing } from "./time-budget.ts";

type Answer = { readonly body?: string | object; readonly movedTo?: string } | UnfurlError;

/** A fetch that answers from `answers` by the URL's origin and path. Anything else fails the test. */
function answering(answers: Readonly<Record<string, Answer | (() => Answer)>>) {
  const asked: string[] = [];
  const fetch: PublicFetch = async (url): Promise<PublicResponse> => {
    const key = url.origin + url.pathname;
    asked.push(key);
    const given = Object.hasOwn(answers, key) ? answers[key]! : undefined;
    if (given === undefined) throw new Error(`Unexpected request to ${url.href}`);
    const answer = typeof given === "function" ? given() : given;
    if (answer instanceof UnfurlError) throw answer;
    const body = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? "");
    return { url: new URL(answer.movedTo ?? url.href), contentType: "", body, bytes: new Uint8Array() };
  };
  return { fetch, asked };
}

const link = (provider: EmbedProvider) => sampleLinks.get(provider.name);
const YOUTUBE_OEMBED = "https://www.youtube.com/oembed";
const YOUTUBE_FRAME = "https://www.youtube-nocookie.com/embed/jNQXAC9IVRw";
const video = { type: "video", title: "Me at the zoo", thumbnail_url: "https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg", html: '<iframe src="https://www.youtube.com/embed/jNQXAC9IVRw?feature=oembed"></iframe>' };
const X_OEMBED = "https://publish.x.com/oembed";
const X_SCRIPT = "https://platform.x.com/widgets.js";
const post = { type: "rich", author_name: "US Department of the Interior", html: `<blockquote><p>Sunsets</p></blockquote><script async src="${X_SCRIPT}"></script>` };

const checkYoutube = (oembed: Answer, frame: Answer = {}) => checkProvider(youtube, link(youtube), answering({ [YOUTUBE_OEMBED]: oembed, [YOUTUBE_FRAME]: frame }).fetch);
const checkX = (oembed: Answer, script: Answer = {}) => checkProvider(x, link(x), answering({ [X_OEMBED]: oembed, [X_SCRIPT]: script }).fetch);

describe("sample links", () => {
  it("has one for every built-in provider, and none left over", () => {
    expect([...sampleLinks.keys()].sort()).toEqual(defaultProviders.map(({ name }) => name).sort());
  });

  it.each(defaultProviders.map((provider) => [provider.name, provider] as const))("%s: the sample fits the definition", (_name, provider) => {
    const embed = matchEmbed(link(provider)!);
    expect(embed?.provider).toBe(provider.name);
    if (provider.frame !== undefined) expect(embedFrame(embed!, { host: "example.com" })).not.toBeNull();
  });
});

describe("checkProvider", () => {
  it("matches a player whose endpoint and frame answer as defined", async () => {
    const report = await checkYoutube({ body: video });
    expect(report).toMatchObject({ provider: "youtube", status: "matches" });
    expect(report.checks.map(({ name, status }) => [name, status])).toEqual([["oembed", "matches"], ["frame", "matches"]]);
  });

  it("matches a post whose widget script answers", async () => {
    const report = await checkX({ body: post });
    expect(report.checks.map(({ name, status }) => [name, status])).toEqual([["oembed", "matches"], ["script", "matches"]]);
  });

  it("checks the script of a widget without oEmbed, and only the page of a plain card", async () => {
    const forGist = answering({ "https://gist.github.com/octocat/6cad326836d38bd3a7ae.js": {} });
    expect(await checkProvider(gist, link(gist), forGist.fetch)).toMatchObject({ status: "matches", checks: [{ name: "script" }] });
    const forCard = answering({ "https://excalidraw.com/": {} });
    expect(await checkProvider(excalidraw, link(excalidraw), forCard.fetch)).toMatchObject({ status: "matches", checks: [{ name: "page" }] });
  });

  it.each([
    ["the thumbnail", { ...video, thumbnail_url: "https://img.example/1.jpg" }, "https://img.example"],
    ["the player", { ...video, html: '<iframe src="https://player.example/1"></iframe>' }, "https://player.example"],
    ["a look-alike player", { ...video, html: '<iframe src="https://notyoutube.com/1"></iframe>' }, "https://notyoutube.com"],
  ])("reports %s on another host as changed", async (_what, body, host) => {
    const report = await checkYoutube({ body });
    expect(report.status).toBe("changed");
    expect(report.checks[0]!.detail).toContain(host);
  });

  it("reports a widget script on another host as changed, and doesn't fetch it", async () => {
    const { fetch, asked } = answering({ [X_OEMBED]: { body: { ...post, html: '<script src="//cdn.example/widgets.js"></script>' } } });
    const report = await checkProvider(x, link(x), fetch);
    expect(report).toMatchObject({ status: "changed", checks: [{ name: "oembed", detail: expect.stringContaining("https://cdn.example") }] });
    expect(asked).toEqual([X_OEMBED]);
  });

  it("reports a frame or script that redirects off its hosts as changed", async () => {
    expect(await checkYoutube({ body: video }, { movedTo: "https://consent.example/" })).toMatchObject({ status: "changed" });
    expect(await checkX({ body: post }, { movedTo: "https://cdn.example/widgets.js" })).toMatchObject({ status: "changed" });
  });

  it("matches an endpoint that moved but redirects, and says where to", async () => {
    const report = await checkYoutube({ body: video, movedTo: "https://oembed.youtube.com/v2" });
    expect(report.status).toBe("matches");
    expect(report.checks[0]!.detail).toContain("https://oembed.youtube.com");
  });

  it.each([
    ["not JSON", "<html>"],
    ["a list", []],
    ["null", "null"],
    ["an error object", { error: { message: "Token required" } }],
  ])("reports an oEmbed answer that is %s as changed", async (_what, body) => {
    expect(await checkYoutube({ body })).toMatchObject({ status: "changed", checks: [{ name: "oembed", status: "changed" }, { name: "frame", status: "matches" }] });
  });

  it.each([
    ["no html", { ...post, html: undefined }],
    ["html without a script", { ...post, html: "<blockquote>Sunsets</blockquote>" }],
    ["more html than a block keeps", { ...post, html: post.html + " ".repeat(20_000) }],
  ])("reports a widget answer with %s as changed", async (_what, body) => {
    expect((await checkX({ body })).status).toBe("changed");
  });

  it.each([
    ["changed", new UnfurlError("upstream-status", "Upstream answered 404", 404)],
    ["changed", new UnfurlError("upstream-status", "Upstream answered 401", 401)],
    ["changed", new UnfurlError("too-large")],
    ["changed", new UnfurlError("unsupported-content", "Unsupported content type text/html")],
    ["changed", new UnfurlError("too-many-redirects")],
    ["refused", new UnfurlError("upstream-status", "Upstream answered 403", 403)],
    ["refused", new UnfurlError("upstream-status", "Upstream answered 429", 429)],
    ["refused", new UnfurlError("upstream-status", "Upstream answered 999", 999)],
    ["unreachable", new UnfurlError("upstream-status", "Upstream answered 503", 503)],
    ["unreachable", new UnfurlError("network", "The request failed")],
    ["unreachable", new UnfurlError("timeout")],
    ["unreachable", new UnfurlError("blocked-address")],
  ] as const)("reports as %s: %s", async (status, error) => {
    const report = await checkYoutube(error);
    expect(report.status).toBe(status);
    expect(report.checks[0]).toMatchObject({ name: "oembed", status });
  });

  it("asks once more when there was no answer, and not after a refusal", async () => {
    const flaky = [new UnfurlError("timeout"), { body: video }];
    const second = answering({ [YOUTUBE_OEMBED]: () => flaky.shift()!, [YOUTUBE_FRAME]: {} });
    expect((await checkProvider(youtube, link(youtube), second.fetch)).status).toBe("matches");
    const down = answering({ [YOUTUBE_OEMBED]: new UnfurlError("network"), [YOUTUBE_FRAME]: new UnfurlError("upstream-status", "Upstream answered 403", 403) });
    await checkProvider(youtube, link(youtube), down.fetch);
    expect(down.asked).toEqual([YOUTUBE_OEMBED, YOUTUBE_OEMBED, YOUTUBE_FRAME]);
  });

  it("asks nothing for a provider without a usable sample", async () => {
    const { fetch, asked } = answering({});
    expect((await checkProvider(youtube, undefined, fetch)).status).toBe("no-sample");
    expect((await checkProvider(youtube, "https://example.com/", fetch)).status).toBe("no-sample");
    const keyed = defaultProviders.find(({ name }) => name === "google-maps")!;
    expect((await checkProvider(keyed, "https://www.google.com/maps/place/Eiffel+Tower/", fetch)).status).toBe("no-sample");
    expect(asked).toEqual([]);
  });

  it("limits every request and names no one in it", async () => {
    const policies: unknown[] = [];
    const { fetch } = answering({ [YOUTUBE_OEMBED]: { body: video }, [YOUTUBE_FRAME]: {} });
    await checkProvider(youtube, link(youtube), (url, request, policy) => {
      policies.push(policy);
      return fetch(url, request, policy);
    });
    expect(policies).toEqual([
      { timeoutMs: 10_000, maxBytes: 1_000_000, userAgent: "EmbedProviderCheck/1.0" },
      { timeoutMs: 10_000, maxBytes: 64_000, userAgent: "EmbedProviderCheck/1.0" },
    ]);
  });

  it("keeps backticks and control characters from an answer out of the report", async () => {
    const report = await checkYoutube(new UnfurlError("unsupported-content", "Unsupported content type ```\u001b[2J\n@someone"));
    expect(report.checks[0]!.detail).toBe("Unsupported content type ????[2J?@someone");
  });

  it("reads hostile markup in time linear in its size", async () => {
    for (const html of ["<script src=".repeat(70_000), "<iframe ".repeat(110_000), "<script a='".repeat(1_800), "<script ".repeat(2_400) + ">"]) {
      const check = () => checkX({ body: { ...post, html } });
      await check();
      const { ms, value } = await timeFastestComputing(check);
      expect(value.status).toBe("changed");
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });
});

describe("checkProviders", () => {
  it("checks at most four providers at once and keeps their order", async () => {
    let running = 0;
    let most = 0;
    const reports = await checkProviders(defaultProviders, sampleLinks, async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      throw new UnfurlError("network", "The request failed");
    });
    expect(most).toBe(4);
    expect(reports.map(({ provider }) => provider)).toEqual(defaultProviders.map(({ name }) => name));
    expect(reports.every(({ status }) => status === "unreachable")).toBe(true);
    expect(exitCodeFor(reports)).toBe(2);
  });

  it("reports a new provider that has no sample link", async () => {
    const [report] = await checkProviders([{ ...youtube, name: "newcomer" }], sampleLinks, answering({}).fetch);
    expect(report).toMatchObject({ provider: "newcomer", status: "no-sample" });
    expect(exitCodeFor([report!])).toBe(1);
    expect(tableOf([report!])).toContain("samples.ts");
  });
});

describe("exitCodeFor", () => {
  const having = (...statuses: ProviderReport["status"][]): ProviderReport[] => statuses.map((status) => ({ provider: "any", status, checks: [] }));

  it.each([
    [0, having("matches", "matches")],
    [0, having("matches", "refused")],
    [1, having("matches", "unreachable", "changed")],
    [1, having("matches", "no-sample")],
    [2, having("matches", "unreachable")],
    [2, having("refused", "refused")],
  ] as const)("is %i", (code, reports) => {
    expect(exitCodeFor(reports)).toBe(code);
  });
});

describe("tableOf", () => {
  it("has a line per check with its host, then the totals", async () => {
    const table = tableOf([await checkYoutube(new UnfurlError("upstream-status", "Upstream answered 403", 403))]);
    expect(table.split("\n")).toEqual([
      "PROVIDER  CHECK   STATUS   HOST                      DETAIL",
      "youtube   oembed  refused  www.youtube.com           Upstream answered 403",
      "youtube   frame   matches  www.youtube-nocookie.com",
      "",
      "1 providers: 0 matches, 1 refused, 0 unreachable, 0 changed, 0 no-sample",
    ]);
  });
});
