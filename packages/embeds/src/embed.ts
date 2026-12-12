import type { Attrs } from "@molat/engine";
import { cleanNumber, cleanText, cleanUrl, isWellFormed } from "./text.ts";

/**
 * What an embed block stores: enough to render it again without asking the provider.
 * Plain JSON, so it fits a block's `attrs`.
 */
export interface EmbedAttrs {
  /** Provider name from the registry, e.g. "youtube", or "oembed" / "link" for any other page. */
  readonly provider: string;
  /** The provider's id for the item, e.g. a video id. Empty for "oembed" and "link". */
  readonly id: string;
  /** The page URL the user pasted, normalized. */
  readonly url: string;
  /** What the item is when a provider has several kinds, e.g. "playlist", "clip", "track". */
  readonly kind?: string;
  /** Where playback starts, in seconds. */
  readonly start?: number;
  readonly title?: string;
  readonly thumbnail?: string;
  readonly width?: number;
  readonly height?: number;
  /** Width divided by height, reserved before anything loads. */
  readonly aspect?: number;
}

/** What the server unfurl returns: the attrs plus what a static card shows. Every string is cleaned. */
export interface EmbedData extends EmbedAttrs {
  readonly description?: string;
  readonly siteName?: string;
  readonly author?: string;
  readonly authorUrl?: string;
  readonly avatar?: string;
  /** A large image or video poster for the card. */
  readonly image?: string;
  /** When the post was published, as the provider wrote it. */
  readonly published?: string;
  /** Provider markup for the opt-in official widget. Only for providers with `widget`, and only ever shown in a sandboxed srcdoc frame. */
  readonly html?: string;
}

const TEXT_FIELDS = ["kind", "title", "description", "siteName", "author", "published"] as const;
const URL_FIELDS = ["thumbnail", "authorUrl", "avatar", "image"] as const;
const NUMBER_FIELDS = ["start", "width", "height", "aspect"] as const;

/**
 * Reads embed attrs or data from untrusted JSON (a stored block, a server response).
 * Returns null when the required fields are missing; drops anything malformed.
 */
export function readEmbedData(value: unknown): EmbedData | null {
  if (typeof value !== "object" || value === null) return null;
  const source = value as Record<string, unknown>;
  const provider = typeof source.provider === "string" && /^[a-z0-9-]{1,40}$/.test(source.provider) ? source.provider : null;
  const url = cleanUrl(source.url);
  if (provider === null || url === undefined) return null;
  // Ids are never put into markup; each provider re-checks its own format before building a frame.
  const id = typeof source.id === "string" && source.id.length <= 512 && isWellFormed(source.id) && !/[\u0000-\u001F\u007F]/.test(source.id) ? source.id : "";
  const data: Record<string, string | number> = { provider, id, url };
  for (const field of TEXT_FIELDS) {
    const value = source[field];
    // Stored text with a lone surrogate was not written by us; refuse it rather than repair it.
    if (typeof value === "string" && !isWellFormed(value)) continue;
    const text = cleanText(value, field === "description" ? 600 : 300);
    if (text !== undefined) data[field] = text;
  }
  for (const field of URL_FIELDS) {
    const href = cleanUrl(source[field]);
    if (href !== undefined) data[field] = href;
  }
  for (const field of NUMBER_FIELDS) {
    const number = cleanNumber(source[field]);
    if (number !== undefined) data[field] = number;
  }
  if (typeof source.html === "string" && source.html.length <= 20_000 && isWellFormed(source.html)) data.html = source.html;
  return data as unknown as EmbedData;
}

/** Embed attrs as block attrs, keeping only the fields a block stores. */
export function toBlockAttrs(embed: EmbedAttrs): Attrs {
  const attrs: Record<string, string | number> = { provider: embed.provider, id: embed.id, url: embed.url };
  for (const field of ["kind", "start", "title", "thumbnail", "width", "height", "aspect"] as const) {
    const value = embed[field];
    if (value !== undefined) attrs[field] = value;
  }
  return attrs;
}
