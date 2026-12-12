// Social posts. They show as static cards built from server-fetched data; the official widget is opt-in.
import { PLAYER_SANDBOX, REFERRER_POLICY, isHostOf, pathSegments, type EmbedProvider } from "../provider.ts";

const POST_ID = /^\d{1,20}$/;
const X_USER = /^[A-Za-z0-9_]{1,15}$/;

export const x: EmbedProvider = {
  name: "x",
  label: "X",
  hosts: ["x.com", "twitter.com"],
  match(url) {
    const segments = pathSegments(url);
    if (segments[0] === "i" && segments[1] === "web" && segments[2] === "status" && POST_ID.test(segments[3] ?? "")) {
      return { id: segments[3]!, kind: "post", url: `https://x.com/i/web/status/${segments[3]}` };
    }
    const [user, status, id] = segments;
    if (user === undefined || !X_USER.test(user) || (status !== "status" && status !== "statuses") || id === undefined || !POST_ID.test(id)) return null;
    return { id, kind: "post", url: `https://x.com/${user}/status/${id}` };
  },
  oembed: "https://publish.x.com/oembed",
  widget: { scriptSrc: ["https://platform.x.com", "https://platform.twitter.com"], frameSrc: ["https://platform.x.com", "https://platform.twitter.com"] },
  csp: { frame: [], img: ["https://pbs.twimg.com", "https://abs.twimg.com"] },
  docs: ["https://docs.x.com/x-for-websites/oembed-api"],
};

const BSKY_ACTOR = /^(did:[a-z]+:[A-Za-z0-9._:%-]{1,200}|[A-Za-z0-9.-]{1,253})$/;
const BSKY_RKEY = /^[A-Za-z0-9._~:-]{1,512}$/;

export const bluesky: EmbedProvider = {
  name: "bluesky",
  label: "Bluesky",
  hosts: ["bsky.app"],
  match(url) {
    const [profile, actor, post, rkey] = pathSegments(url);
    if (profile !== "profile" || post !== "post" || actor === undefined || rkey === undefined || !BSKY_ACTOR.test(actor) || !BSKY_RKEY.test(rkey)) return null;
    return { id: `${actor}/${rkey}`, kind: "post", url: `https://bsky.app/profile/${actor}/post/${rkey}` };
  },
  oembed: "https://embed.bsky.app/oembed",
  widget: { scriptSrc: ["https://embed.bsky.app"], frameSrc: ["https://embed.bsky.app"] },
  csp: { frame: [], img: ["https://cdn.bsky.app"] },
  docs: ["https://docs.bsky.app/docs/advanced-guides/oembed"],
};

const SHORTCODE = /^[A-Za-z0-9_-]{5,40}$/;

export const threads: EmbedProvider = {
  name: "threads",
  label: "Threads",
  hosts: ["threads.com", "threads.net"],
  match(url) {
    const segments = pathSegments(url);
    if (segments[0] === "t" && SHORTCODE.test(segments[1] ?? "")) return { id: segments[1]!, kind: "post", url: `https://www.threads.com/t/${segments[1]}` };
    const [user, post, code] = segments;
    if (user?.startsWith("@") && /^@[A-Za-z0-9._]{1,30}$/.test(user) && post === "post" && code !== undefined && SHORTCODE.test(code)) {
      return { id: code, kind: "post", url: `https://www.threads.com/${user}/post/${code}` };
    }
    return null;
  },
  // Tokenless since April 2026 (Threads changelog); the server can still send a token.
  oembed: "https://graph.threads.com/v1.0/oembed",
  widget: { scriptSrc: ["https://www.threads.com", "https://www.threads.net"], frameSrc: ["https://www.threads.com", "https://www.threads.net"] },
  csp: { frame: [], img: ["https://*.cdninstagram.com", "https://*.fbcdn.net"] },
  docs: ["https://developers.facebook.com/docs/threads/tools-and-resources/embed-a-threads-post", "https://developers.facebook.com/docs/threads/changelog"],
};

export const instagram: EmbedProvider = {
  name: "instagram",
  label: "Instagram",
  hosts: ["instagram.com", "instagr.am"],
  match(url) {
    const segments = pathSegments(url);
    const at = segments.findIndex((segment) => segment === "p" || segment === "reel" || segment === "tv");
    if (at < 0 || at > 1) return null;
    const code = segments[at + 1];
    if (code === undefined || !SHORTCODE.test(code)) return null;
    const kind = segments[at] === "p" ? "post" : "reel";
    return { id: code, kind, url: `https://www.instagram.com/${segments[at]}/${code}/` };
  },
  // Tokenless since June 2026 (Meta developer blog, "Tokenless access to Meta oEmbed APIs").
  oembed: "https://graph.facebook.com/v27.0/instagram_oembed",
  widget: { scriptSrc: ["https://www.instagram.com"], frameSrc: ["https://www.instagram.com"] },
  csp: { frame: [], img: ["https://*.cdninstagram.com", "https://*.fbcdn.net"] },
  docs: ["https://developers.facebook.com/docs/instagram-platform/oembed", "https://developers.facebook.com/blog/post/2026/06/15/tokenless-access-to-meta-oembed-apis/"],
};

const REDDIT_ID = /^[a-z0-9]{1,12}$/;
const SUBREDDIT = /^[A-Za-z0-9_]{2,21}$/;

export const reddit: EmbedProvider = {
  name: "reddit",
  label: "Reddit",
  hosts: ["reddit.com", "redd.it"],
  match(url) {
    const segments = pathSegments(url);
    if (isHostOf(url, "redd.it")) return REDDIT_ID.test(segments[0] ?? "") ? { id: segments[0]!, kind: "post", url: `https://www.reddit.com/comments/${segments[0]}/` } : null;
    const [r, sub, comments, id, slug, comment] = segments;
    if (r !== "r" || sub === undefined || !SUBREDDIT.test(sub) || comments !== "comments" || id === undefined || !REDDIT_ID.test(id)) return null;
    const isComment = comment !== undefined && REDDIT_ID.test(comment);
    const path = `r/${sub}/comments/${id}/${slug === undefined ? "" : `${encodeURIComponent(slug)}/`}${isComment ? `${comment}/` : ""}`;
    return { id: isComment ? `${id}/${comment}` : id, kind: isComment ? "comment" : "post", url: `https://www.reddit.com/${path}` };
  },
  oembed: "https://www.reddit.com/oembed",
  widget: { scriptSrc: ["https://embed.reddit.com"], frameSrc: ["https://embed.reddit.com"] },
  csp: { frame: [], img: ["https://*.redd.it", "https://*.redditmedia.com"] },
  docs: ["https://oembed.com/providers.json"],
};

const LINKEDIN_ID = /^(activity|share|ugcPost):(\d{10,25})$/;

export const linkedin: EmbedProvider = {
  name: "linkedin",
  label: "LinkedIn",
  hosts: ["linkedin.com"],
  match(url) {
    const segments = pathSegments(url);
    const urn = segments.find((segment) => segment.startsWith("urn:li:"));
    let id: string | undefined;
    if (urn !== undefined && (segments[0] === "feed" || segments[0] === "embed")) id = urn.slice("urn:li:".length);
    else if (segments[0] === "posts" && segments[1] !== undefined) {
      const activity = /-activity-(\d{10,25})-/.exec(segments[1]);
      if (activity !== null) id = `activity:${activity[1]}`;
    }
    if (id === undefined || !LINKEDIN_ID.test(id)) return null;
    return { id, kind: "post", url: `https://www.linkedin.com/feed/update/urn:li:${id}/` };
  },
  frame(embed) {
    if (!LINKEDIN_ID.test(embed.id)) return null;
    // The URL LinkedIn's "Embed this post" menu produces.
    return { src: `https://www.linkedin.com/embed/feed/update/urn:li:${embed.id}`, allow: "fullscreen", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY, height: 600 };
  },
  csp: { frame: ["https://www.linkedin.com"], img: ["https://media.licdn.com"] },
  docs: ["https://www.linkedin.com/help/linkedin/answer/a522537"],
};
