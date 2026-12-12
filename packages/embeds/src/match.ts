import type { EmbedAttrs } from "./embed.ts";
import { isHostOf, type EmbedFrame, type EmbedProvider, type FrameContext } from "./provider.ts";
import { defaultProviders } from "./providers/index.ts";
import { cleanUrl, isWellFormed } from "./text.ts";

/**
 * A pasted string as an http(s) URL, or null. Adds "https://" when the scheme is missing.
 * Refuses credentials, and ports other than the default and `allowedPorts`: no provider uses them.
 */
export function parseEmbedUrl(input: string | URL, allowedPorts: readonly number[] = []): URL | null {
  const text = typeof input === "string" ? input.trim() : input.href;
  if (text === "" || text.length > 2048 || /\s/.test(text)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "" || (url.port !== "" && !allowedPorts.includes(Number(url.port))) || url.hostname === "") return null;
  return url;
}

/** The provider whose hosts include this URL's host and that recognizes the URL. */
function findMatch(url: URL, providers: readonly EmbedProvider[]) {
  for (const provider of providers) {
    if (!provider.hosts.some((host) => isHostOf(url, host))) continue;
    const match = provider.match(url);
    if (match !== null) return { provider, match };
  }
  return null;
}

/**
 * Embed attrs for a URL a provider knows, or null. Runs anywhere, without network.
 * Short links that hide the id (vm.tiktok.com, spotify.link) return null: the server unfurl follows them.
 */
export function matchEmbed(input: string | URL, providers: readonly EmbedProvider[] = defaultProviders): EmbedAttrs | null {
  const url = parseEmbedUrl(input);
  return url === null ? null : matchParsedUrl(url, providers);
}

/** `matchEmbed` for a URL already checked by `parseEmbedUrl`. */
export function matchParsedUrl(url: URL, providers: readonly EmbedProvider[] = defaultProviders): EmbedAttrs | null {
  const found = findMatch(url, providers);
  if (found === null) return null;
  const { provider, match } = found;
  const canonical = cleanUrl(match.url ?? url.href);
  if (canonical === undefined) return null;
  return {
    provider: provider.name,
    id: match.id,
    url: canonical,
    ...(match.kind === undefined ? {} : { kind: match.kind }),
    ...(match.start === undefined ? {} : { start: match.start }),
    ...(match.thumbnail === undefined ? {} : { thumbnail: match.thumbnail }),
    ...(match.height === undefined ? {} : { height: match.height }),
    ...(match.aspect === undefined ? {} : { aspect: match.aspect }),
  };
}

/** Attrs for a page no provider knows: shown as a link card. */
export function linkEmbed(input: string | URL): EmbedAttrs | null {
  const url = parseEmbedUrl(input);
  return url === null ? null : { provider: "link", id: "", url: url.href };
}

export function findProvider(name: string, providers: readonly EmbedProvider[] = defaultProviders): EmbedProvider | undefined {
  return providers.find((provider) => provider.name === name);
}

/** The iframe for an embed, or null when it shows as a card (no frame, or the context lacks what the provider needs). */
export function embedFrame(embed: EmbedAttrs, context: FrameContext = {}, providers: readonly EmbedProvider[] = defaultProviders): EmbedFrame | null {
  // A lone surrogate makes encodeURIComponent throw inside frame builders.
  if (!isWellFormed(embed.id)) return null;
  return findProvider(embed.provider, providers)?.frame?.(embed, context) ?? null;
}
