// Compares what embed providers answer today with their definitions in packages/embeds (#76).
import { embedFrame, matchEmbed, readEmbedData, type EmbedAttrs, type EmbedProvider } from "@molat/embeds";
import { UnfurlError, fetchPublic, type PublicRequest, type PublicResponse } from "@molat/embeds/server";
import { attributesOf } from "../../packages/embeds/src/server/page.ts";
import { cleanUrl, htmlTokens } from "../../packages/embeds/src/text.ts";

/** "changed" is an answer that differs from the definition; "refused" and "unreachable" say nothing about the embed. */
export type CheckStatus = "matches" | "refused" | "unreachable" | "changed" | "no-sample";

/** One thing asked of a provider. */
export interface ProviderCheck {
  readonly name: "sample" | "oembed" | "script" | "frame" | "page";
  readonly status: CheckStatus;
  readonly url: string;
  /** What differed, or why there was no answer. Empty when all is as defined. */
  readonly detail: string;
}

export interface ProviderReport {
  readonly provider: string;
  /** The most serious status among the checks. */
  readonly status: CheckStatus;
  readonly checks: readonly ProviderCheck[];
}

export type PublicFetch = typeof fetchPublic;

const SEVERITY: readonly CheckStatus[] = ["matches", "refused", "unreachable", "changed", "no-sample"];
const JSON_TYPES = ["application/json", "text/json", "application/json+oembed", "text/javascript"];
const HTML_TYPES = ["text/html", "application/xhtml+xml"];
const SCRIPT_TYPES = ["text/javascript", "application/javascript", "application/x-javascript", "text/ecmascript", "application/ecmascript"];
/** The oEmbed fields a card is built from. An answer with none of them is of no use. */
const CARD_FIELDS = ["title", "author_name", "provider_name", "thumbnail_url", "html"];
/** Statuses that turn away automated clients. 999 is LinkedIn's. */
const REFUSALS = new Set([403, 429, 451, 999]);
const PROVIDERS_AT_ONCE = 4;
const MAX_SCRIPTS = 3;
const TIMEOUT_MS = 10_000;
/** What unfurl allows an oEmbed answer. */
const MAX_JSON_BYTES = 1_000_000;
/** Frames, scripts and pages only have to answer; the start of the body is enough. */
const MAX_START_BYTES = 64_000;
const USER_AGENT = "EmbedProviderCheck/1.0";

/** Printable ASCII without backticks, so an answer can't format or notify anyone where the report is posted. */
function plain(text: string): string {
  return text.slice(0, 300).replace(/[^\x20-\x7e]|`/g, "?");
}

/** What a failed request says about the provider. */
function failureOf(error: unknown): { status: CheckStatus; detail: string } {
  if (!(error instanceof UnfurlError)) throw error;
  const detail = plain(error.message);
  switch (error.code) {
    case "network":
    case "timeout":
    // The name resolved to a private address, as filtering resolvers answer.
    case "blocked-address":
      return { status: "unreachable", detail };
    case "upstream-status":
      if (error.status !== undefined && REFUSALS.has(error.status)) return { status: "refused", detail };
      if (error.status !== undefined && (error.status >= 500 || error.status === 408)) return { status: "unreachable", detail };
      return { status: "changed", detail: error.status === 404 || error.status === 410 ? `${detail}; the sample may be gone` : detail };
    default:
      return { status: "changed", detail };
  }
}

/** True when a Content-Security-Policy with these sources lets `url` load. */
function isAllowedBy(sources: readonly string[], url: URL): boolean {
  return sources.some((source) => {
    const wildcard = /^https:\/\/\*(\.[a-z0-9.-]+)$/.exec(source);
    return wildcard === null ? url.origin === source : url.protocol === "https:" && url.port === "" && url.hostname.endsWith(wildcard[1]!);
  });
}

/** The absolute `src` of every `tag` in provider markup. */
function sourcesOf(html: string, tag: "script" | "iframe"): URL[] {
  const urls: URL[] = [];
  for (const token of htmlTokens(html)) {
    if (token.kind !== "tag" || token.isEnd || token.name !== tag) continue;
    const src = cleanUrl(attributesOf(html.slice(token.start, token.end)).get("src"), "https://example.com/");
    if (src !== undefined) urls.push(new URL(src));
  }
  return urls;
}

/** The first of `urls` these sources don't allow, as a sentence, or undefined. */
function outsideOf(sources: readonly string[], urls: readonly URL[], what: string): string | undefined {
  const stray = urls.find((url) => !isAllowedBy(sources, url));
  return stray === undefined ? undefined : `${what} on ${stray.origin}, expected ${sources.join(" or ") || "none"}`;
}

/** What an oEmbed answer has that the definition doesn't expect, or undefined. */
function oembedDifference(provider: EmbedProvider, embed: EmbedAttrs, answer: Record<string, unknown>, base: URL): string | undefined {
  if (!CARD_FIELDS.some((field) => typeof answer[field] === "string" && answer[field] !== "")) return `The answer has none of ${CARD_FIELDS.join(", ")}`;
  if (typeof answer.thumbnail_url === "string" && answer.thumbnail_url !== "") {
    const thumbnail = cleanUrl(answer.thumbnail_url, base);
    if (thumbnail === undefined) return "thumbnail_url is not a web address";
    const stray = outsideOf(provider.csp.img, [new URL(thumbnail)], "The thumbnail is");
    if (stray !== undefined) return stray;
  }
  // The same limits a stored block has: unfurl drops markup past them.
  const html = readEmbedData({ ...embed, html: answer.html })?.html;
  if (provider.widget !== undefined) {
    if (html === undefined) return "The answer has no html the widget can use";
    const scripts = sourcesOf(html, "script");
    if (scripts.length === 0) return "The widget's html loads no script";
    return outsideOf(provider.widget.scriptSrc, scripts, "The widget's script is") ?? outsideOf(provider.widget.frameSrc, sourcesOf(html, "iframe"), "The widget's frame is");
  }
  if (html === undefined) return undefined;
  // A provider may answer with its ordinary player where we use another, such as youtube-nocookie.com.
  const own = provider.hosts.flatMap((host) => [`https://${host}`, `https://*.${host}`]);
  return outsideOf([...provider.csp.frame, ...own], sourcesOf(html, "iframe"), "The player is");
}

/** Checks one provider against `link`, a public item of its. Asks nothing when the link doesn't fit the definition. */
export async function checkProvider(provider: EmbedProvider, link: string | undefined, fetch: PublicFetch = fetchPublic): Promise<ProviderReport> {
  const checks: ProviderCheck[] = [];
  const add = (name: ProviderCheck["name"], url: string, status: CheckStatus, detail = "") => checks.push({ name, url, status, detail });
  const report = (): ProviderReport => ({
    provider: provider.name,
    status: SEVERITY[Math.max(0, ...checks.map((check) => SEVERITY.indexOf(check.status)))]!,
    checks,
  });

  /** The answer, asked for a second time when there was none; or null, once the failure is noted. */
  async function ask(name: ProviderCheck["name"], url: string, request: PublicRequest): Promise<PublicResponse | null> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fetch(new URL(url), request, { timeoutMs: TIMEOUT_MS, maxBytes: request.allowPartial ? MAX_START_BYTES : MAX_JSON_BYTES, userAgent: USER_AGENT });
      } catch (error) {
        const { status, detail } = failureOf(error);
        if (status === "unreachable" && attempt === 1) continue;
        add(name, url, status, detail);
        return null;
      }
    }
  }

  /** Asks for a frame or script and checks that redirects stay where the page's policy lets it load. */
  async function askWithin(name: "frame" | "script", url: string, accept: readonly string[], sources: readonly string[]): Promise<void> {
    const response = await ask(name, url, { accept, allowPartial: true });
    if (response === null) return;
    const stray = outsideOf(sources, [response.url], "It redirects to a page");
    add(name, url, stray === undefined ? "matches" : "changed", stray);
  }

  if (link === undefined) {
    add("sample", "", "no-sample", "Add a public link to test-support/embed-providers/samples.ts");
    return report();
  }
  const embed = matchEmbed(link, [provider]);
  const frame = embed === null ? null : embedFrame(embed, { host: "example.com" }, [provider]);
  if (embed === null || (provider.frame !== undefined && frame === null)) {
    add("sample", link, "no-sample", embed === null ? "The provider's match no longer knows this link" : "This link shows as a card, so the frame can't be checked");
    return report();
  }

  let widgetHtml = provider.widget?.html?.(embed) ?? undefined;
  if (provider.oembed !== undefined) {
    const url = `${provider.oembed}?${new URLSearchParams({ url: embed.url, format: "json" })}`;
    const response = await ask("oembed", url, { accept: JSON_TYPES });
    if (response !== null) {
      let answer: unknown;
      try {
        answer = JSON.parse(response.body);
      } catch {
        answer = null;
      }
      const isObject = typeof answer === "object" && answer !== null && !Array.isArray(answer);
      const difference = isObject ? oembedDifference(provider, embed, answer as Record<string, unknown>, response.url) : "The answer is not a JSON object";
      if (difference === undefined) {
        const isMoved = response.url.origin !== new URL(provider.oembed).origin;
        add("oembed", url, "matches", isMoved ? `Still works, but redirects to ${response.url.origin}` : "");
        if (provider.widget !== undefined) widgetHtml = (answer as { html: string }).html;
      } else add("oembed", url, "changed", plain(difference));
    }
  }
  if (provider.widget !== undefined && widgetHtml !== undefined) {
    const scripts = new Set(sourcesOf(widgetHtml, "script").map((url) => url.href));
    for (const script of [...scripts].slice(0, MAX_SCRIPTS)) await askWithin("script", script, SCRIPT_TYPES, provider.widget.scriptSrc);
  }
  if (frame !== null) await askWithin("frame", frame.src, HTML_TYPES, provider.csp.frame);
  if (checks.length === 0) {
    // Nothing but a link card: its page is all there is to check.
    if ((await ask("page", embed.url, { accept: HTML_TYPES, allowPartial: true })) !== null) add("page", embed.url, "matches");
  }
  return report();
}

/** Checks every provider, a few at a time, and reports in the order given. */
export async function checkProviders(providers: readonly EmbedProvider[], links: ReadonlyMap<string, string>, fetch: PublicFetch = fetchPublic): Promise<ProviderReport[]> {
  const reports: ProviderReport[] = [];
  let next = 0;
  async function work(): Promise<void> {
    while (next < providers.length) {
      const at = next++;
      const provider = providers[at]!;
      reports[at] = await checkProvider(provider, links.get(provider.name), fetch);
    }
  }
  await Promise.all(Array.from({ length: PROVIDERS_AT_ONCE }, work));
  return reports;
}

/**
 * 1 when a provider changed or has no usable sample. Otherwise 2 when something was unreachable or
 * nothing matched at all, since that run proves little. Otherwise 0; a refusal alone doesn't fail.
 */
export function exitCodeFor(reports: readonly ProviderReport[]): 0 | 1 | 2 {
  if (reports.some(({ status }) => status === "changed" || status === "no-sample")) return 1;
  if (reports.some(({ status }) => status === "unreachable") || !reports.some(({ status }) => status === "matches")) return 2;
  return 0;
}

function hostOf(url: string): string {
  return URL.canParse(url) ? new URL(url).hostname : "-";
}

/** The reports as a plain-text table, one line per check, then the totals. */
export function tableOf(reports: readonly ProviderReport[]): string {
  const rows = [["PROVIDER", "CHECK", "STATUS", "HOST", "DETAIL"], ...reports.flatMap((report) => report.checks.map((check) => [report.provider, check.name, check.status, hostOf(check.url), check.detail]))];
  const widths = [0, 1, 2, 3].map((column) => Math.max(...rows.map((row) => row[column]!.length)));
  const lines = rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ").trimEnd());
  const totals = SEVERITY.map((status) => `${reports.filter((report) => report.status === status).length} ${status}`).join(", ");
  return `${lines.join("\n")}\n\n${reports.length} providers: ${totals}`;
}
