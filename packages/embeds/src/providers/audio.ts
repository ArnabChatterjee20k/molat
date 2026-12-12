import { PLAYER_SANDBOX, REFERRER_POLICY, pathSegments, type EmbedProvider } from "../provider.ts";

const SPOTIFY_TYPES = new Set(["track", "album", "playlist", "artist", "show", "episode"]);
const SPOTIFY_ID = /^(track|album|playlist|artist|show|episode)\/([A-Za-z0-9]{22})$/;

export const spotify: EmbedProvider = {
  name: "spotify",
  label: "Spotify",
  hosts: ["open.spotify.com"],
  match(url) {
    const segments = pathSegments(url).filter((segment, index) => !(index === 0 && (segment.startsWith("intl-") || segment === "embed")));
    const [type, id] = segments;
    if (type === undefined || !SPOTIFY_TYPES.has(type) || id === undefined || !/^[A-Za-z0-9]{22}$/.test(id)) return null;
    return { id: `${type}/${id}`, kind: type, height: type === "track" || type === "episode" ? 152 : 352, url: `https://open.spotify.com/${type}/${id}` };
  },
  frame(embed) {
    const parts = SPOTIFY_ID.exec(embed.id);
    if (parts === null) return null;
    const isCompact = parts[1] === "track" || parts[1] === "episode";
    // The allow list Spotify's own oEmbed iframe carries.
    return { src: `https://open.spotify.com/embed/${parts[1]}/${parts[2]}`, allow: "autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY, height: isCompact ? 152 : 352 };
  },
  oembed: "https://open.spotify.com/oembed",
  csp: { frame: ["https://open.spotify.com"], img: ["https://i.scdn.co", "https://image-cdn-ak.spotifycdn.com", "https://image-cdn-fa.spotifycdn.com"] },
  docs: ["https://developer.spotify.com/documentation/embeds", "https://developer.spotify.com/documentation/embeds/reference/oembed"],
};

const SOUNDCLOUD_PATH = /^([a-z0-9_-]{1,100})\/(sets\/)?([a-z0-9_-]{1,200})$/;
const SOUNDCLOUD_RESERVED = new Set(["discover", "search", "stream", "upload", "you", "pages", "charts", "messages", "settings", "terms-of-use"]);

export const soundcloud: EmbedProvider = {
  name: "soundcloud",
  label: "SoundCloud",
  hosts: ["soundcloud.com"],
  match(url) {
    if (url.hostname !== "soundcloud.com" && url.hostname !== "www.soundcloud.com" && url.hostname !== "m.soundcloud.com") return null;
    const segments = pathSegments(url).map((segment) => segment.toLowerCase());
    if (segments[0] === undefined || SOUNDCLOUD_RESERVED.has(segments[0])) return null;
    const path = segments.length === 3 && segments[1] === "sets" ? `${segments[0]}/sets/${segments[2]}` : segments.length === 2 ? `${segments[0]}/${segments[1]}` : null;
    if (path === null || !SOUNDCLOUD_PATH.test(path) || segments[1] === "tracks" || segments[1] === "albums" || segments[1] === "likes") return null;
    const isSet = path.includes("/sets/");
    return { id: path, kind: isSet ? "playlist" : "track", height: isSet ? 450 : 166, url: `https://soundcloud.com/${path}` };
  },
  frame(embed) {
    const parts = SOUNDCLOUD_PATH.exec(embed.id);
    if (parts === null) return null;
    const page = encodeURIComponent(`https://soundcloud.com/${embed.id}`);
    return { src: `https://w.soundcloud.com/player/?url=${page}&auto_play=true`, allow: "autoplay; encrypted-media", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY, height: parts[2] === undefined ? 166 : 450 };
  },
  oembed: "https://soundcloud.com/oembed",
  csp: { frame: ["https://w.soundcloud.com"], img: ["https://i1.sndcdn.com"] },
  docs: ["https://developers.soundcloud.com/docs/api/html5-widget", "https://oembed.com/providers.json"],
};

const APPLE_MUSIC_PATH = /^([a-z]{2})\/(album|playlist|song|music-video|station)\/([\p{L}\p{N}_-]{1,200}\/)?((?:pl|ra)\.[A-Za-z0-9.-]{1,80}|\d{1,15})(\?i=\d{1,15})?$/u;

export const appleMusic: EmbedProvider = {
  name: "apple-music",
  label: "Apple Music",
  hosts: ["music.apple.com"],
  match(url) {
    if (url.hostname !== "music.apple.com" && url.hostname !== "embed.music.apple.com") return null;
    const segments = pathSegments(url);
    const track = url.searchParams.get("i");
    const path = `${segments.join("/")}${track !== null && /^\d{1,15}$/.test(track) ? `?i=${track}` : ""}`;
    const parts = APPLE_MUSIC_PATH.exec(path);
    if (parts === null) return null;
    const isCompact = parts[2] === "song" || parts[5] !== undefined;
    return { id: path, kind: parts[2]!, height: isCompact ? 175 : 450, url: `https://music.apple.com/${path}` };
  },
  frame(embed) {
    const parts = APPLE_MUSIC_PATH.exec(embed.id);
    if (parts === null) return null;
    const isCompact = parts[2] === "song" || parts[5] !== undefined;
    // Same path on embed.music.apple.com, as in the code from "Copy Embed Code".
    return { src: `https://embed.music.apple.com/${encodeURI(embed.id)}`, allow: "autoplay; encrypted-media; fullscreen; clipboard-write", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY, height: isCompact ? 175 : 450 };
  },
  csp: { frame: ["https://embed.music.apple.com"], img: ["https://*.mzstatic.com"] },
  docs: ["https://support.apple.com/guide/music-web/apdm0783785d/web"],
};

