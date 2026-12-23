import { isSafeImageUrl, isSafeLinkUrl } from "@molat/engine";
import type { Attrs } from "@molat/engine";
import { readEmbedData, toBlockAttrs, type EmbedAttrs, type EmbedData } from "./embed.ts";
import { embedFrame, findProvider, linkEmbed, matchEmbed } from "./match.ts";
import type { EmbedFrame, EmbedProvider, FrameContext } from "./provider.ts";
import { defaultProviders } from "./providers/index.ts";
import { cleanText, htmlTokens } from "./text.ts";

const STYLE = `
:host { display: block; --ease-out: cubic-bezier(0.23, 1, 0.32, 1); }
:host([hidden]) { display: none; }
/* In the editor: a gutter around the embed that isn't a control, so a click there selects the block. Layout doesn't move. */
:host([data-block-id]) { padding: 6px; margin: -6px; border-radius: calc(var(--molat-embed-radius, 12px) + 6px); cursor: default; }
:host(.molat-selected) { outline: 2px solid var(--molat-embed-focus, Highlight); outline-offset: -2px; }
.frame { position: relative; width: 100%; overflow: hidden; border-radius: var(--molat-embed-radius, 12px); background: var(--molat-embed-backdrop, #111); }
.facade { position: absolute; inset: 0; display: block; width: 100%; height: 100%; margin: 0; padding: 0; border: 0; background: transparent; color: #fff; font: inherit; text-align: start; cursor: pointer; }
.facade:focus-visible { outline: 2px solid var(--molat-embed-focus, Highlight); outline-offset: -4px; }
.thumbnail { display: block; width: 100%; height: 100%; object-fit: cover; }
.play { position: absolute; left: 50%; top: 50%; width: 64px; height: 64px; display: grid; place-items: center; border-radius: 50%; background: rgb(0 0 0 / 0.72); transform: translate(-50%, -50%); transition: transform 160ms var(--ease-out), opacity 160ms var(--ease-out); }
.facade:active .play { transform: translate(-50%, -50%) scale(0.97); }
@media (hover: hover) and (pointer: fine) { .facade:hover .play { transform: translate(-50%, -50%) scale(1.04); } }
.caption { position: absolute; left: 0; right: 0; bottom: 0; display: flex; gap: 8px; align-items: baseline; padding: 24px 14px 12px; background: linear-gradient(transparent, rgb(0 0 0 / 0.7)); font-size: 14px; line-height: 1.3; }
.label { font-weight: 600; flex: none; }
.title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: 0.9; }
iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
.card { display: grid; gap: 8px; padding: 14px 16px; border: 1px solid var(--molat-embed-border, rgb(128 128 128 / 0.3)); border-radius: var(--molat-embed-radius, 12px); color: inherit; text-decoration: none; overflow-wrap: anywhere; }
.card:focus-visible { outline: 2px solid var(--molat-embed-focus, Highlight); outline-offset: 2px; }
.byline { display: flex; gap: 8px; align-items: center; font-size: 14px; }
.avatar { width: 32px; height: 32px; border-radius: 50%; object-fit: cover; }
.author { font-weight: 600; }
.site, .meta { font-size: 13px; opacity: 0.7; }
.card .title { white-space: normal; font-weight: 600; opacity: 1; }
.text { margin: 0; line-height: 1.45; }
.image { width: 100%; max-height: 360px; object-fit: cover; border-radius: 8px; }
@media (prefers-reduced-motion: reduce) {
  .play, .facade:active .play, .facade:hover .play { transform: translate(-50%, -50%); transition: opacity 160ms ease; }
}
`;

const PLAY_ICON = '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true" focusable="false"><path fill="currentColor" d="M8 5.5v13l11-6.5z"/></svg>';

/** An ISO timestamp as a local date ("Oct 17, 2024"); anything else as written. */
function readableDate(value: string | undefined): string | undefined {
  if (value === undefined || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/**
 * The one first-party script in a widget's srcdoc: it reports the document's height to the parent
 * whenever it changes, as `{ type: "molat-embed-size", height }`. The CSP allows it by hash only.
 * The message holds nothing but a number, so it goes to any parent ("*"): the srcdoc's opaque
 * origin can't name the page's.
 */
export const WIDGET_SIZE_SCRIPT =
  '(()=>{let last=0;const send=()=>{const height=Math.ceil(document.documentElement.getBoundingClientRect().height);if(height!==last){last=height;parent.postMessage({type:"molat-embed-size",height},"*")}};new ResizeObserver(send).observe(document.documentElement);addEventListener("load",send)})()';
/** `sha256-` of WIDGET_SIZE_SCRIPT, for the srcdoc's CSP. A test recomputes it. */
export const WIDGET_SIZE_SCRIPT_HASH = "sha256-qK+60+sxsGHcSa9P+3/smeAhsP33TjjaykV7dWOmdcg=";
/** Heights a widget may ask for. The ceiling bounds a widget whose content grows with its frame. */
const MIN_WIDGET_HEIGHT = 80;
const MAX_WIDGET_HEIGHT = 4000;

/**
 * Builds the srcdoc for the opt-in official widget: provider markup under a CSP that only allows the
 * provider's scripts and frames, plus the size script.
 */
export function widgetDocument(html: string, provider: EmbedProvider): string | null {
  const widget = provider.widget;
  // Same limit readEmbedData keeps for provider markup.
  if (widget === undefined || html.length > 20_000) return null;
  const sources = (list: readonly string[]) => (list.length === 0 ? "'none'" : list.join(" "));
  const csp = [
    "default-src 'none'",
    `script-src '${WIDGET_SIZE_SCRIPT_HASH}'${widget.scriptSrc.map((source) => ` ${source}`).join("")}`,
    `frame-src ${sources(widget.frameSrc)}`,
    `connect-src ${sources(widget.scriptSrc)}`,
    "img-src https: data:",
    "media-src https:",
    "style-src https: 'unsafe-inline'",
    "font-src https: data:",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  // Rebuilt from tokens (linear time): drops meta and base tags, keeps everything else as written.
  // The size script sits in the head, so markup that never closes a tag can't swallow it.
  const kept: string[] = [];
  for (const token of htmlTokens(html)) {
    if (token.kind === "tag" && !token.isEnd && (token.name === "meta" || token.name === "base")) continue;
    kept.push(html.slice(token.start, token.end));
  }
  const body = kept.join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank"><style>body{margin:0}</style><script>${WIDGET_SIZE_SCRIPT}</script></head><body>${body}</body></html>`;
}

/** The last height each widget reported, by embed URL, so a widget shown again starts at its size. */
const widgetHeights = new Map<string, number>();
const MAX_REMEMBERED_HEIGHTS = 500;

function rememberHeight(url: string, height: number): void {
  widgetHeights.delete(url);
  widgetHeights.set(url, height);
  if (widgetHeights.size > MAX_REMEMBERED_HEIGHTS) widgetHeights.delete(widgetHeights.keys().next().value!);
}

/** The height in a size message from a widget's srcdoc, within bounds, or null if it isn't one. */
function reportedHeight(data: unknown): number | null {
  if (typeof data !== "object" || data === null) return null;
  const { type, height } = data as { type?: unknown; height?: unknown };
  if (type !== "molat-embed-size" || typeof height !== "number" || !Number.isFinite(height)) return null;
  return Math.min(MAX_WIDGET_HEIGHT, Math.max(MIN_WIDGET_HEIGHT, Math.ceil(height)));
}

/** Longest Retry-After worth waiting for; past it the card stays as it is. */
const MAX_RETRY_AFTER_MS = 60_000;
/** Retries are spread over this long, so a page's embeds told the same delay don't all return at once. */
const RETRY_SPREAD_MS = 2_000;

/** The time in an HTTP date ("Wed, 21 Oct 2026 07:28:00 GMT"), or null for any other text. */
function httpDate(text: string | null): number | null {
  // Date.parse alone also reads "-1" and "1.5" as dates.
  if (text === null || !/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return null;
  const time = Date.parse(text);
  return Number.isNaN(time) ? null : time;
}

/** How long a 429 or 503 asks callers to wait, or null when it doesn't say, or says more than a minute. */
function retryDelay(response: Response): number | null {
  if (response.status !== 429 && response.status !== 503) return null;
  const retryAfter = response.headers.get("retry-after")?.trim() ?? "";
  let delay: number;
  if (/^\d+$/.test(retryAfter)) delay = Number(retryAfter) * 1000;
  else {
    const time = httpDate(retryAfter);
    if (time === null) return null;
    // Measured on the server's clock when it sent one, so a wrong clock here doesn't matter.
    delay = Math.max(0, time - (httpDate(response.headers.get("date")) ?? Date.now()));
  }
  return delay <= MAX_RETRY_AFTER_MS ? delay : null;
}

// Lets the package load in Node and workers, where only the URL matching is used.
const ElementBase = (typeof HTMLElement === "undefined" ? class {} : HTMLElement) as typeof HTMLElement;

/**
 * `<molat-embed>`: shows an embed without loading anything from the provider until the reader asks.
 *
 * - Set `embed` (EmbedAttrs or unfurled EmbedData) or the `src` attribute (a URL).
 * - Players show a click-to-load facade; posts and other pages show a static card.
 * - `unfurl="/api/unfurl"` fetches card data for `src` from your server. A 429 or 503 with a
 *   `Retry-After` of at most a minute is tried once more after that delay.
 * - `widgets` turns on official widgets for posts, in a sandboxed frame. The frame takes the height
 *   its content reports, with no animation, and starts at the last height known for that URL
 *   (`embed.height`, else one seen earlier on the page), so loading shifts nothing it has seen
 *   before. Each new height is dispatched as `molat-embed-resize` with `detail: { height }`;
 *   store it in the block's `height` to reserve it next time.
 * - `host` is the embedding hostname for providers that need it (Twitch, Calendly); defaults to the page's.
 * - `thumbnails="none"` loads no images at all, so no third party sees the reader before a click.
 */
export class MolatEmbed extends ElementBase {
  static readonly observedAttributes = ["src", "unfurl", "widgets", "host", "thumbnails"];

  /** The providers this element knows. */
  providers: readonly EmbedProvider[] = defaultProviders;
  /** Extra frame context, e.g. `{ googleMapsKey }`. `host` comes from the attribute or the page. */
  context: FrameContext = {};
  /** Rewrites every image URL before it is loaded, e.g. to serve thumbnails from your own origin. */
  imageSource: (url: string) => string = (url) => url;
  /**
   * Headers for each request to the `unfurl` endpoint, such as `{ authorization: "Bearer …" }` for
   * molat-server. Called per request, so a token can be refreshed in between.
   */
  unfurlHeaders: () => Record<string, string> | Promise<Record<string, string>> = () => ({});

  #embed: EmbedData | null = null;
  #isActive = false;
  #request = 0;
  /** The timer of a refused unfurl's one retry. */
  #retry: ReturnType<typeof setTimeout> | undefined;
  /** The last failure reported, so a value that keeps failing is reported once in a row. */
  #lastFailure: string | null = null;
  readonly #root: ShadowRoot;
  /** The widget frame on show, and the box whose height it sets. */
  #widget: { frame: HTMLIFrameElement; box: HTMLElement; url: string } | null = null;
  readonly #onMessage = (event: MessageEvent): void => {
    const widget = this.#widget;
    // Only the frame this element made may size it: its srcdoc's window, never another frame or the page.
    if (widget === null || event.source === null || event.source !== widget.frame.contentWindow) return;
    const height = reportedHeight(event.data);
    if (height === null || widget.box.style.height === `${height}px`) return;
    widget.box.style.height = `${height}px`;
    rememberHeight(widget.url, height);
    this.dispatchEvent(new CustomEvent("molat-embed-resize", { bubbles: true, composed: true, detail: { height } }));
  };

  constructor() {
    super();
    this.#root = this.attachShadow({ mode: "open" });
    // Values set before the element was defined are own properties hiding the setters: re-set them.
    for (const name of ["embed", "attrs"] as const) {
      if (!Object.hasOwn(this, name)) continue;
      const value = (this as Record<string, unknown>)[name];
      delete (this as Record<string, unknown>)[name];
      (this as Record<string, unknown>)[name] = value;
    }
  }

  /** The embed as block attrs. Set by the editor view for an embed block; same as setting `embed`. */
  get attrs(): Attrs | null {
    return this.#embed === null ? null : toBlockAttrs(this.#embed);
  }

  set attrs(value: Attrs | null) {
    // Only the attrs an embed block declares: a stored block may keep others (from a newer client) as data.
    const read = value === null ? null : readEmbedData(value);
    const next = read === null ? null : readEmbedData(toBlockAttrs(read));
    // The same embed again (an unrelated re-render) keeps a playing frame playing.
    if (JSON.stringify(next === null ? null : toBlockAttrs(next)) === JSON.stringify(this.attrs)) return;
    this.embed = next;
  }

  get embed(): EmbedData | null {
    return this.#embed;
  }

  set embed(value: EmbedAttrs | EmbedData | null) {
    this.#embed = value === null ? null : readEmbedData(value);
    this.#isActive = false;
    this.#request++;
    clearTimeout(this.#retry);
    this.#render();
  }

  connectedCallback(): void {
    window.addEventListener("message", this.#onMessage);
    this.#render();
    void this.#unfurl();
  }

  disconnectedCallback(): void {
    window.removeEventListener("message", this.#onMessage);
    clearTimeout(this.#retry);
  }

  attributeChangedCallback(name: string, previous: string | null, next: string | null): void {
    if (previous === next) return;
    if (name === "src") {
      const url = next ?? "";
      let failure: { error: unknown } | null = null;
      let embed: EmbedAttrs | null;
      try {
        embed = matchEmbed(url, this.providers) ?? linkEmbed(url);
      } catch (error) {
        // A custom provider's match() threw; the URL still gets a link card.
        failure = { error };
        embed = linkEmbed(url);
      }
      this.embed = embed;
      if (failure !== null) this.#report(failure.error, url, `src:${url}`);
      void this.#unfurl();
      return;
    }
    if (name === "unfurl") void this.#unfurl();
    this.#render();
  }

  /** Swaps the facade for the provider's frame. Same as clicking it. */
  activate(): void {
    if (this.#isActive) return;
    this.#isActive = true;
    this.#render();
    this.#root.querySelector("iframe")?.focus();
  }

  async #unfurl(isRetry = false): Promise<void> {
    clearTimeout(this.#retry);
    const endpoint = this.getAttribute("unfurl");
    const embed = this.#embed;
    // Counted even when nothing is sent, so an answer still on its way after `unfurl` was removed is dropped.
    const request = ++this.#request;
    if (endpoint === null || embed === null || embed.title !== undefined || !this.isConnected) return;
    // Fragments never reach a server; some hold secrets (Excalidraw keeps the scene key there).
    const target = embed.url.split("#")[0]!;
    try {
      const extra = this.unfurlHeaders();
      // Awaited only when it is a promise, so a plain object adds no tick before the request.
      const headers = { ...(extra instanceof Promise ? await extra : extra), accept: "application/json" };
      if (request !== this.#request || !this.isConnected) return;
      const response = await fetch(`${endpoint}${endpoint.includes("?") ? "&" : "?"}url=${encodeURIComponent(target)}`, { credentials: "same-origin", headers });
      if (!response.ok) {
        const delay = isRetry || request !== this.#request || !this.isConnected ? null : retryDelay(response);
        if (delay !== null) this.#retry = setTimeout(() => void this.#unfurl(true), delay + Math.random() * RETRY_SPREAD_MS);
        return;
      }
      const data = readEmbedData(await response.json());
      if (data === null || request !== this.#request) return;
      this.#embed = data.url === target ? { ...data, url: embed.url } : data;
      const hadFocus = this.#root.activeElement !== null;
      this.#render();
      // Drawing replaced the focused link or button; focus goes to the new one.
      if (hadFocus && this.#root.activeElement === null) this.#root.querySelector<HTMLElement>("a, button, iframe")?.focus({ preventScroll: true });
    } catch {
      // The link card stays; unfurl is an enhancement.
    }
  }

  #frameContext(): FrameContext {
    const host = this.getAttribute("host") ?? (typeof location === "undefined" ? undefined : location.hostname);
    return { ...this.context, ...(host ? { host } : {}) };
  }

  /**
   * Draws the embed. A provider or a stored block that makes drawing throw gets the link card
   * instead, so no error escapes the setter or the lifecycle callbacks. The error is reported.
   */
  #render(): void {
    this.#widget = null;
    try {
      this.#draw();
      this.#lastFailure = null;
    } catch (error) {
      this.#drawFallback();
      this.#report(error, this.#embed?.url ?? "", `embed:${JSON.stringify(this.#embed)}`);
    }
  }

  /**
   * Reports a caught error to `reportError` (the console and `window.onerror`), or `console.error`
   * where that is missing, and as a bubbling `molat-embed-error` event with `{ error, src }`.
   * Both happen in a microtask, after the failing call has returned, so a listener that sets
   * `embed` again can't recurse. `failure` names the failing value: the same one failing again
   * in a row is not reported again, so re-applying it from a listener can't loop either.
   */
  #report(error: unknown, src: string, failure: string): void {
    if (failure === this.#lastFailure) return;
    this.#lastFailure = failure;
    queueMicrotask(() => {
      if (typeof (globalThis as { reportError?: unknown }).reportError === "function") globalThis.reportError(error);
      else console.error(error);
      this.dispatchEvent(new CustomEvent("molat-embed-error", { bubbles: true, composed: true, detail: { error, src } }));
    });
  }

  #drawFallback(): void {
    const root = this.#root;
    const embed = this.#embed;
    const style = document.createElement("style");
    style.textContent = STYLE;
    root.replaceChildren(style);
    if (embed === null) return;
    try {
      root.append(this.#card(embed, new URL(embed.url).hostname));
    } catch {
      // Only a custom imageSource can still throw here; a bare link needs nothing from it.
      // This is the same failure #render reports, so it isn't reported again.
      root.replaceChildren(style);
      const link = document.createElement("a");
      link.className = "card";
      link.setAttribute("part", "card");
      if (isSafeLinkUrl(embed.url)) link.href = embed.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer nofollow";
      link.textContent = embed.url;
      root.append(link);
    }
  }

  #draw(): void {
    const root = this.#root;
    const embed = this.#embed;
    const provider = embed === null ? undefined : findProvider(embed.provider, this.providers);
    const label = embed === null ? "" : (provider?.label ?? cleanText(embed.siteName, 60) ?? new URL(embed.url).hostname);
    const title = embed?.title ?? label;
    const frame = embed === null ? null : embedFrame(embed, this.#frameContext(), this.providers);
    // A playing frame is never rebuilt for the same source: reloading would restart it and drop focus.
    const playing = this.#isActive ? root.querySelector("iframe:not([srcdoc])") : null;
    if (playing !== null && frame !== null && playing.getAttribute("src") === frame.src) {
      playing.setAttribute("title", `${label}: ${title}`);
      return;
    }
    root.replaceChildren();
    const style = document.createElement("style");
    style.textContent = STYLE;
    root.append(style);
    if (embed === null) return;
    if (frame !== null) {
      root.append(this.#isActive ? this.#frame(frame, label, title) : this.#facade(frame, label, embed));
      return;
    }
    const widgetHtml = this.hasAttribute("widgets") && provider?.widget !== undefined ? (embed.html ?? provider.widget.html?.(embed) ?? null) : null;
    const srcdoc = widgetHtml === null || provider === undefined ? null : widgetDocument(widgetHtml, provider);
    root.append(srcdoc === null ? this.#card(embed, label) : this.#widgetFrame(srcdoc, embed, label, title));
  }

  /** The image URL to load after `imageSource`, or null when the shared image policy refuses it. */
  #imageUrl(url: string): string | null {
    if (this.getAttribute("thumbnails") === "none") return null;
    const source = this.imageSource(url);
    return isSafeImageUrl(source) ? source : null;
  }

  #box(frame: Pick<EmbedFrame, "aspect" | "height">): HTMLDivElement {
    const box = document.createElement("div");
    box.className = "frame";
    box.setAttribute("part", "frame");
    if (frame.height !== undefined) box.style.height = `${frame.height}px`;
    else box.style.aspectRatio = String(frame.aspect ?? 16 / 9);
    return box;
  }

  #facade(frame: EmbedFrame, label: string, embed: EmbedData): HTMLElement {
    const box = this.#box(frame);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "facade";
    button.setAttribute("part", "facade");
    button.setAttribute("aria-label", `Load ${label}: ${embed.title ?? embed.url}`);
    const thumbnail = embed.thumbnail ?? embed.image;
    const thumbnailUrl = thumbnail === undefined ? null : this.#imageUrl(thumbnail);
    if (thumbnailUrl !== null) {
      const image = lazyImage("thumbnail", thumbnailUrl);
      button.append(image);
    }
    const play = document.createElement("span");
    play.className = "play";
    play.innerHTML = PLAY_ICON;
    const caption = document.createElement("span");
    caption.className = "caption";
    const name = document.createElement("span");
    name.className = "label";
    name.textContent = label;
    caption.append(name);
    if (embed.title !== undefined) {
      const title = document.createElement("span");
      title.className = "title";
      title.textContent = embed.title;
      caption.append(title);
    }
    button.append(play, caption);
    button.addEventListener("click", () => this.activate());
    box.append(button);
    return box;
  }

  #frame(frame: EmbedFrame, label: string, title: string): HTMLElement {
    const box = this.#box(frame);
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", frame.sandbox);
    iframe.setAttribute("allow", frame.allow);
    iframe.setAttribute("referrerpolicy", frame.referrerPolicy);
    iframe.setAttribute("loading", "lazy");
    iframe.setAttribute("title", `${label}: ${title}`);
    if (frame.allow.includes("fullscreen")) iframe.setAttribute("allowfullscreen", "");
    iframe.src = frame.src;
    box.append(iframe);
    return box;
  }

  #widgetFrame(srcdoc: string, embed: EmbedData, label: string, title: string): HTMLElement {
    const box = this.#box({ height: embed.height ?? widgetHeights.get(embed.url) ?? 560 });
    const iframe = document.createElement("iframe");
    // No allow-same-origin: the markup runs in an opaque origin, away from the page and its storage.
    iframe.setAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.setAttribute("loading", "lazy");
    iframe.setAttribute("title", `${label}: ${title}`);
    iframe.srcdoc = srcdoc;
    box.append(iframe);
    this.#widget = { frame: iframe, box, url: embed.url };
    return box;
  }

  #card(embed: EmbedData, label: string): HTMLElement {
    const link = document.createElement("a");
    link.className = "card";
    link.setAttribute("part", "card");
    if (isSafeLinkUrl(embed.url)) link.href = embed.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer nofollow";
    const add = (parent: HTMLElement, tag: string, className: string, text: string | undefined) => {
      if (text === undefined) return;
      const element = document.createElement(tag);
      element.className = className;
      element.textContent = text;
      parent.append(element);
    };
    const image = (className: string, url: string | undefined) => {
      const src = url === undefined ? null : this.#imageUrl(url);
      if (src === null) return null;
      return lazyImage(className, src);
    };
    const byline = document.createElement("span");
    byline.className = "byline";
    const avatar = image("avatar", embed.avatar);
    if (avatar !== null) byline.append(avatar);
    add(byline, "span", "author", embed.author);
    add(byline, "span", "site", label);
    link.append(byline);
    if (embed.title !== embed.description) add(link, "span", "title", embed.title);
    add(link, "p", "text", embed.description);
    const media = image("image", embed.image ?? embed.thumbnail);
    if (media !== null) link.append(media);
    add(link, "span", "meta", [readableDate(embed.published), new URL(embed.url).hostname].filter(Boolean).join(" · "));
    return link;
  }
}

/** Registers `<molat-embed>` (or `name`) once. Safe to call more than once. */
export function defineMolatEmbed(name = "molat-embed"): void {
  if (typeof customElements !== "undefined" && customElements.get(name) === undefined) customElements.define(name, class extends MolatEmbed {});
}

/**
 * A decorative image that loads when it nears the viewport and sends no referrer. One that fails
 * (a refused proxy request, a removed upstream image) is taken out, so no broken-image icon shows.
 */
function lazyImage(className: string, src: string): HTMLImageElement {
  const image = document.createElement("img");
  image.className = className;
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  image.referrerPolicy = "no-referrer";
  image.addEventListener("error", () => image.remove(), { once: true });
  image.src = src;
  return image;
}

declare global {
  interface HTMLElementTagNameMap {
    "molat-embed": MolatEmbed;
  }
}
