import { PLAYER_SANDBOX, REFERRER_POLICY, isHostOf, isHostname, parseStartTime, pathSegments, type EmbedProvider } from "../provider.ts";

const VIDEO = 16 / 9;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_LIST = /^[A-Za-z0-9_-]{2,64}$/;

export const youtube: EmbedProvider = {
  name: "youtube",
  label: "YouTube",
  hosts: ["youtube.com", "youtube-nocookie.com", "youtu.be"],
  match(url) {
    const segments = pathSegments(url);
    const start = parseStartTime(url.searchParams.get("t") ?? url.searchParams.get("start"));
    let id: string | undefined;
    if (isHostOf(url, "youtu.be")) id = segments[0];
    else if (segments[0] === "watch") id = url.searchParams.get("v") ?? undefined;
    else if (segments[0] === "shorts" || segments[0] === "live" || segments[0] === "embed" || segments[0] === "v") {
      if (segments[0] === "embed" && segments[1] === "videoseries") id = undefined;
      else id = segments[1];
    }
    if (id !== undefined && YOUTUBE_ID.test(id)) {
      const isShort = segments[0] === "shorts";
      const page = isShort ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`;
      return {
        id,
        kind: isShort ? "short" : "video",
        ...(start === undefined ? {} : { start }),
        aspect: isShort ? 9 / 16 : VIDEO,
        thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
        url: start === undefined ? page : `${page}${isShort ? "?" : "&"}t=${start}s`,
      };
    }
    const list = url.searchParams.get("list");
    if ((segments[0] === "playlist" || segments[0] === "embed") && list !== null && YOUTUBE_LIST.test(list)) {
      return { id: list, kind: "playlist", aspect: VIDEO, url: `https://www.youtube.com/playlist?list=${list}` };
    }
    return null;
  },
  frame(embed) {
    // Privacy-enhanced mode: https://support.google.com/youtube/answer/171780
    const base = "https://www.youtube-nocookie.com/embed";
    let src: string;
    if (embed.kind === "playlist") {
      if (!YOUTUBE_LIST.test(embed.id)) return null;
      src = `${base}?listType=playlist&list=${embed.id}&autoplay=1`;
    } else {
      if (!YOUTUBE_ID.test(embed.id)) return null;
      src = `${base}/${embed.id}?autoplay=1${embed.start ? `&start=${Math.floor(embed.start)}` : ""}`;
    }
    return { src, allow: "autoplay; encrypted-media; picture-in-picture; fullscreen", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY, aspect: embed.aspect ?? VIDEO };
  },
  oembed: "https://www.youtube.com/oembed",
  csp: { frame: ["https://www.youtube-nocookie.com"], img: ["https://i.ytimg.com"] },
  docs: ["https://developers.google.com/youtube/player_parameters", "https://support.google.com/youtube/answer/171780"],
};

const VIMEO_ID = /^(\d{1,12})(?:\/([0-9a-f]{6,20}))?$/;

export const vimeo: EmbedProvider = {
  name: "vimeo",
  label: "Vimeo",
  hosts: ["vimeo.com"],
  match(url) {
    const segments = pathSegments(url);
    let id: string | undefined;
    let hash = url.searchParams.get("h") ?? undefined;
    if (isHostOf(url, "player.vimeo.com")) {
      if (segments[0] === "video") id = segments[1];
    } else if (url.hostname === "vimeo.com" || url.hostname === "www.vimeo.com") {
      const numeric = segments.findIndex((segment) => /^\d+$/.test(segment));
      if (numeric === 0 || (numeric > 0 && ["channels", "groups", "album", "showcase", "video"].includes(segments[0] ?? ""))) {
        id = segments[numeric];
        hash ??= numeric === 0 && segments[1] !== undefined && /^[0-9a-f]{6,20}$/.test(segments[1]) ? segments[1] : undefined;
      }
    }
    if (id === undefined || !/^\d{1,12}$/.test(id)) return null;
    const full = hash !== undefined && /^[0-9a-f]{6,20}$/.test(hash) ? `${id}/${hash}` : id;
    return { id: full, kind: "video", aspect: VIDEO, url: `https://vimeo.com/${full}` };
  },
  frame(embed) {
    const parts = VIMEO_ID.exec(embed.id);
    if (parts === null) return null;
    const hash = parts[2] === undefined ? "" : `&h=${parts[2]}`;
    const start = embed.start ? `#t=${Math.floor(embed.start)}s` : "";
    // dnt=1: the player sets no tracking cookies for the session.
    return { src: `https://player.vimeo.com/video/${parts[1]}?dnt=1&autoplay=1${hash}${start}`, allow: "autoplay; fullscreen; picture-in-picture; encrypted-media", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY, aspect: embed.aspect ?? VIDEO };
  },
  oembed: "https://vimeo.com/api/oembed.json",
  csp: { frame: ["https://player.vimeo.com"], img: ["https://i.vimeocdn.com"] },
  docs: ["https://developer.vimeo.com/api/oembed/videos", "https://help.vimeo.com/hc/en-us/articles/12426260232977"],
};

const LOOM_ID = /^[0-9a-f]{32}$/;

export const loom: EmbedProvider = {
  name: "loom",
  label: "Loom",
  hosts: ["loom.com"],
  match(url) {
    const [kind, id] = pathSegments(url);
    if ((kind === "share" || kind === "embed") && id !== undefined && LOOM_ID.test(id)) return { id, kind: "video", aspect: VIDEO, url: `https://www.loom.com/share/${id}` };
    return null;
  },
  frame(embed) {
    if (!LOOM_ID.test(embed.id)) return null;
    return { src: `https://www.loom.com/embed/${embed.id}?autoplay=1`, allow: "autoplay; fullscreen; picture-in-picture", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY, aspect: embed.aspect ?? VIDEO };
  },
  oembed: "https://www.loom.com/v1/oembed",
  csp: { frame: ["https://www.loom.com"], img: ["https://cdn.loom.com"] },
  docs: ["https://dev.loom.com/docs/embed-sdk/api", "https://oembed.com/providers.json"],
};

const TWITCH_CHANNEL = /^[A-Za-z0-9_]{3,25}$/;
const TWITCH_CLIP = /^[A-Za-z0-9_-]{3,100}$/;
const TWITCH_RESERVED = new Set(["directory", "downloads", "jobs", "p", "search", "settings", "subscriptions", "turbo", "videos", "wallet", "inventory", "drops", "friends", "messages", "moderator", "prime", "store"]);

/** Seconds as Twitch's "1h2m3s" time format. */
function twitchTime(seconds: number): string {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 3600)}h${Math.floor((whole % 3600) / 60)}m${whole % 60}s`;
}

export const twitch: EmbedProvider = {
  name: "twitch",
  label: "Twitch",
  hosts: ["twitch.tv"],
  match(url) {
    const segments = pathSegments(url);
    if (isHostOf(url, "clips.twitch.tv")) {
      const slug = segments[0] === "embed" ? url.searchParams.get("clip") : segments[0];
      return slug && TWITCH_CLIP.test(slug) ? { id: slug, kind: "clip", aspect: VIDEO, url: `https://clips.twitch.tv/${slug}` } : null;
    }
    if (isHostOf(url, "player.twitch.tv")) {
      const channel = url.searchParams.get("channel");
      const video = url.searchParams.get("video")?.replace(/^v/, "");
      if (channel && TWITCH_CHANNEL.test(channel)) return { id: channel.toLowerCase(), kind: "channel", aspect: VIDEO, url: `https://www.twitch.tv/${channel.toLowerCase()}` };
      if (video && /^\d{1,15}$/.test(video)) return { id: video, kind: "video", aspect: VIDEO, url: `https://www.twitch.tv/videos/${video}` };
      return null;
    }
    // Channel, video and clip pages live on the main site only (dev.twitch.tv/docs is not a channel).
    if (!["twitch.tv", "www.twitch.tv", "m.twitch.tv"].includes(url.hostname)) return null;
    const [first, second, third] = segments;
    if (first === "videos" && second !== undefined && /^\d{1,15}$/.test(second)) {
      const start = parseStartTime(url.searchParams.get("t"));
      return { id: second, kind: "video", aspect: VIDEO, ...(start === undefined ? {} : { start }), url: `https://www.twitch.tv/videos/${second}` };
    }
    if (first === undefined || TWITCH_RESERVED.has(first.toLowerCase()) || !TWITCH_CHANNEL.test(first)) return null;
    if (second === "clip" && third !== undefined && TWITCH_CLIP.test(third)) return { id: third, kind: "clip", aspect: VIDEO, url: `https://clips.twitch.tv/${third}` };
    if (second !== undefined) return null;
    return { id: first.toLowerCase(), kind: "channel", aspect: VIDEO, url: `https://www.twitch.tv/${first.toLowerCase()}` };
  },
  frame(embed, context) {
    // Twitch requires the embedding host as `parent`; without it the player refuses to load.
    const host = context.host?.toLowerCase();
    if (host === undefined || !isHostname(host)) return null;
    const parent = `parent=${host}`;
    let src: string;
    if (embed.kind === "clip" && TWITCH_CLIP.test(embed.id)) src = `https://clips.twitch.tv/embed?clip=${embed.id}&${parent}&autoplay=true`;
    else if (embed.kind === "video" && /^\d{1,15}$/.test(embed.id)) src = `https://player.twitch.tv/?video=v${embed.id}&${parent}${embed.start ? `&time=${twitchTime(embed.start)}` : ""}`;
    else if (embed.kind === "channel" && TWITCH_CHANNEL.test(embed.id)) src = `https://player.twitch.tv/?channel=${embed.id}&${parent}`;
    else return null;
    return { src, allow: "autoplay; fullscreen", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY, aspect: VIDEO };
  },
  csp: { frame: ["https://player.twitch.tv", "https://clips.twitch.tv"], img: ["https://static-cdn.jtvnw.net"] },
  docs: ["https://dev.twitch.tv/docs/embed/video-and-clips/"],
};

const TIKTOK_ID = /^\d{8,25}$/;

export const tiktok: EmbedProvider = {
  name: "tiktok",
  label: "TikTok",
  hosts: ["tiktok.com"],
  match(url) {
    const segments = pathSegments(url);
    let id: string | undefined;
    if (segments[0] === "player" && segments[1] === "v1") id = segments[2];
    else if (segments[0]?.startsWith("@") && (segments[1] === "video" || segments[1] === "photo")) id = segments[2];
    else if (segments[0] === "embed" && segments[1] === "v2") id = segments[2];
    if (id === undefined || !TIKTOK_ID.test(id)) return null;
    const author = segments[0]?.startsWith("@") ? segments[0] : undefined;
    return { id, kind: "video", aspect: 9 / 16, ...(author === undefined ? {} : { url: `https://www.tiktok.com/${author}/video/${id}` }) };
  },
  frame(embed) {
    if (!TIKTOK_ID.test(embed.id)) return null;
    return { src: `https://www.tiktok.com/player/v1/${embed.id}?autoplay=1`, allow: "autoplay; fullscreen; encrypted-media; picture-in-picture", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY, aspect: 9 / 16 };
  },
  oembed: "https://www.tiktok.com/oembed",
  csp: { frame: ["https://www.tiktok.com"], img: ["https://*.tiktokcdn.com", "https://*.tiktokcdn-us.com"] },
  docs: ["https://developers.tiktok.com/doc/embed-player", "https://developers.tiktok.com/doc/embed-videos"],
};
