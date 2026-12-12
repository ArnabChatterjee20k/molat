import type { EmbedAttrs } from "./embed.ts";

/** What a provider found in a URL. */
export interface ProviderMatch {
  readonly id: string;
  readonly kind?: string;
  readonly start?: number;
  readonly aspect?: number;
  readonly height?: number;
  readonly thumbnail?: string;
  /** A canonical page URL when it differs from the pasted one. */
  readonly url?: string;
}

/** The embedding page, for providers that must be told who embeds them. */
export interface FrameContext {
  /** Hostname of the page showing the embed, e.g. "docs.example.com". Twitch and Calendly need it. */
  readonly host?: string;
  /** Name sent to Figma as `embed-host`. Defaults to "molat". */
  readonly appName?: string;
  /** A Maps Embed API key. Without one, Google Maps links show as cards. */
  readonly googleMapsKey?: string;
}

/** The values of an iframe's `referrerpolicy`, declared here so server code can use this file without the DOM types. */
export type ReferrerPolicy =
  | ""
  | "no-referrer"
  | "no-referrer-when-downgrade"
  | "origin"
  | "origin-when-cross-origin"
  | "same-origin"
  | "strict-origin"
  | "strict-origin-when-cross-origin"
  | "unsafe-url";

/** How to show an embed in an iframe. */
export interface EmbedFrame {
  readonly src: string;
  readonly allow: string;
  readonly sandbox: string;
  readonly referrerPolicy: ReferrerPolicy;
  /** Width divided by height. Either this or `height` reserves the space. */
  readonly aspect?: number;
  readonly height?: number;
}

/** The opt-in official widget: provider markup shown in a sandboxed srcdoc frame, limited by a CSP. */
export interface ProviderWidget {
  readonly scriptSrc: readonly string[];
  readonly frameSrc: readonly string[];
  /** Markup to show when the server sent none, built from the id. */
  html?(embed: EmbedAttrs): string | null;
}

/** One provider: which URLs it knows and how to show them. Adding a provider means adding one of these. */
export interface EmbedProvider {
  /** Stored in `EmbedAttrs.provider`. Lowercase, stable. */
  readonly name: string;
  /** Shown to people, e.g. "YouTube". */
  readonly label: string;
  /** Hostnames this provider answers for. A host matches itself and its subdomains, nothing else. */
  readonly hosts: readonly string[];
  match(url: URL): ProviderMatch | null;
  /** The iframe for an embed. Absent or null: the embed shows as a card. Must re-check `embed.id`, which may come from storage. */
  frame?(embed: EmbedAttrs, context: FrameContext): EmbedFrame | null;
  /** The provider's oEmbed endpoint, used by the server unfurl. */
  readonly oembed?: string;
  readonly widget?: ProviderWidget;
  /** Origins the embed needs in a Content-Security-Policy. */
  readonly csp: { readonly frame: readonly string[]; readonly img: readonly string[] };
  /** The official pages the URL formats and endpoints come from. */
  readonly docs: readonly string[];
}

/** Sandbox for media players: scripts in their own origin, fullscreen, opening the provider in a new tab. */
export const PLAYER_SANDBOX = "allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox";
/** Sandbox for interactive apps that also submit forms (bookings, forms, code playgrounds). */
export const APP_SANDBOX = `${PLAYER_SANDBOX} allow-forms`;
/** Sends only the embedding origin. YouTube and Google Maps require a referrer; nothing gets the full page URL. */
export const REFERRER_POLICY: ReferrerPolicy = "strict-origin-when-cross-origin";

/** True when `url`'s host is `domain` or one of its subdomains. "youtube.com.evil.test" is not "youtube.com". */
export function isHostOf(url: URL, domain: string): boolean {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return host === domain || host.endsWith(`.${domain}`);
}

/** True for a plain DNS hostname like "docs.example.com": safe to put in a query string. */
export function isHostname(value: string): boolean {
  return /^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(value);
}

/** The non-empty path segments of a URL, decoded where valid. */
export function pathSegments(url: URL): string[] {
  return url.pathname
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
}

/** A playback position like "90", "90s", "1m30s" or "1h2m3s", in seconds. */
export function parseStartTime(value: string | null): number | undefined {
  if (value === null || value === "") return undefined;
  if (/^\d+$/.test(value)) return Number(value) || undefined;
  const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (parts === null) return undefined;
  const seconds = Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0);
  return seconds > 0 ? seconds : undefined;
}
