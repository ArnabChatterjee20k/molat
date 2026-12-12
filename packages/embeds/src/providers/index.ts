import type { EmbedProvider } from "../provider.ts";
import { appleMusic, soundcloud, spotify } from "./audio.ts";
import { bluesky, instagram, linkedin, reddit, threads, x } from "./posts.ts";
import { loom, tiktok, twitch, vimeo, youtube } from "./video.ts";
import { calendly, codepen, codesandbox, excalidraw, figma, gist, googleDocs, googleMaps, miro, stackblitz, typeform } from "./work.ts";

export { appleMusic, bluesky, calendly, codepen, codesandbox, excalidraw, figma, gist, googleDocs, googleMaps, instagram, linkedin, loom, miro, reddit, soundcloud, spotify, stackblitz, threads, tiktok, twitch, typeform, vimeo, x, youtube };

/** Every built-in provider. Pass your own list to `matchEmbed` to add or remove some. */
export const defaultProviders: readonly EmbedProvider[] = [
  youtube, vimeo, loom, twitch, tiktok,
  x, bluesky, threads, instagram, reddit, linkedin,
  spotify, soundcloud, appleMusic,
  figma, codepen, codesandbox, stackblitz, gist,
  googleMaps, googleDocs, miro, excalidraw, calendly, typeform,
];
