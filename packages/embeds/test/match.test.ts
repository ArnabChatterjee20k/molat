import { describe, expect, it } from "vitest";
import { defaultProviders, embedFrame, matchEmbed, parseEmbedUrl, readEmbedData, toBlockAttrs, type EmbedAttrs, type EmbedProvider } from "../src/index.ts";
import { capLength, cleanText } from "../src/text.ts";

type Row = readonly [input: string, expected: Partial<EmbedAttrs> | null];

const rows: readonly Row[] = [
  // YouTube
  ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", { provider: "youtube", id: "dQw4w9WgXcQ", kind: "video", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }],
  ["https://m.youtube.com/watch?v=dQw4w9WgXcQ&feature=share", { provider: "youtube", id: "dQw4w9WgXcQ" }],
  ["youtube.com/watch?v=dQw4w9WgXcQ", { provider: "youtube", id: "dQw4w9WgXcQ" }],
  ["https://youtu.be/dQw4w9WgXcQ?t=43", { provider: "youtube", id: "dQw4w9WgXcQ", start: 43, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=43s" }],
  ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s&list=PL123", { provider: "youtube", id: "dQw4w9WgXcQ", start: 90 }],
  ["https://www.youtube.com/shorts/dQw4w9WgXcQ", { provider: "youtube", id: "dQw4w9WgXcQ", kind: "short", aspect: 9 / 16 }],
  ["https://www.youtube.com/live/dQw4w9WgXcQ", { provider: "youtube", kind: "video" }],
  ["https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=10", { provider: "youtube", start: 10 }],
  ["https://www.youtube.com/playlist?list=PLC77007E23FF423C6", { provider: "youtube", id: "PLC77007E23FF423C6", kind: "playlist" }],
  ["https://www.youtube.com/watch?v=short", null],
  ["https://www.youtube.com/feed/subscriptions", null],
  ["https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ", null],
  ["https://evilyoutube.com/watch?v=dQw4w9WgXcQ", null],
  ["https://youtube.com@evil.test/watch?v=dQw4w9WgXcQ", null],
  ["https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ", null],
  ["javascript:alert(1)//youtube.com/watch?v=dQw4w9WgXcQ", null],
  // Vimeo
  ["https://vimeo.com/76979871", { provider: "vimeo", id: "76979871" }],
  ["https://vimeo.com/76979871/8a7b6c5d4e", { provider: "vimeo", id: "76979871/8a7b6c5d4e" }],
  ["https://player.vimeo.com/video/76979871?h=8a7b6c5d4e", { provider: "vimeo", id: "76979871/8a7b6c5d4e" }],
  ["https://vimeo.com/channels/staffpicks/76979871", { provider: "vimeo", id: "76979871" }],
  ["https://vimeo.com/about", null],
  // Loom
  ["https://www.loom.com/share/0281766fa2d04bb788eaf19e65135184?sid=x", { provider: "loom", id: "0281766fa2d04bb788eaf19e65135184" }],
  ["https://www.loom.com/share/not-an-id", null],
  // Twitch
  ["https://www.twitch.tv/monstercat", { provider: "twitch", id: "monstercat", kind: "channel" }],
  ["https://m.twitch.tv/videos/123456789?t=1h2m3s", { provider: "twitch", id: "123456789", kind: "video", start: 3723 }],
  ["https://clips.twitch.tv/AwkwardHelplessSalamanderSwiftRage", { provider: "twitch", id: "AwkwardHelplessSalamanderSwiftRage", kind: "clip" }],
  ["https://www.twitch.tv/monstercat/clip/Some-Clip_Slug", { provider: "twitch", id: "Some-Clip_Slug", kind: "clip" }],
  ["https://www.twitch.tv/directory", null],
  ["https://dev.twitch.tv/docs", null],
  ["https://help.twitch.tv/s/article", null],
  // TikTok
  ["https://www.tiktok.com/@scout2015/video/6718335390845095173", { provider: "tiktok", id: "6718335390845095173", aspect: 9 / 16 }],
  ["https://www.tiktok.com/player/v1/6718335390845095173", { provider: "tiktok", id: "6718335390845095173" }],
  ["https://vm.tiktok.com/ZMabc123/", null],
  // X / Twitter
  ["https://x.com/Interior/status/463440424141459456", { provider: "x", id: "463440424141459456", kind: "post" }],
  ["https://mobile.twitter.com/Interior/status/463440424141459456?s=20", { provider: "x", url: "https://x.com/Interior/status/463440424141459456" }],
  ["https://twitter.com/i/web/status/463440424141459456", { provider: "x", id: "463440424141459456" }],
  ["https://x.com/Interior", null],
  ["https://x.com.evil.test/Interior/status/463440424141459456", null],
  // Bluesky
  ["https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l", { provider: "bluesky", id: "bsky.app/3l6oveex3ii2l" }],
  ["https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur/post/3l6oveex3ii2l", { provider: "bluesky" }],
  // Threads
  ["https://www.threads.net/@zuck/post/C8l5cFnS0Bs", { provider: "threads", id: "C8l5cFnS0Bs", url: "https://www.threads.com/@zuck/post/C8l5cFnS0Bs" }],
  ["https://www.threads.com/t/C8l5cFnS0Bs", { provider: "threads", id: "C8l5cFnS0Bs" }],
  // Instagram
  ["https://www.instagram.com/p/C0gWQXUrlQ5/?igsh=abc", { provider: "instagram", id: "C0gWQXUrlQ5", kind: "post" }],
  ["https://instagram.com/someone/reel/C0gWQXUrlQ5", { provider: "instagram", kind: "reel" }],
  ["https://instagr.am/p/C0gWQXUrlQ5", { provider: "instagram" }],
  ["https://www.instagram.com/someone/", null],
  // Reddit
  ["https://www.reddit.com/r/programming/comments/abc123/some_title/", { provider: "reddit", id: "abc123", kind: "post" }],
  ["https://old.reddit.com/r/programming/comments/abc123/some_title/def456/", { provider: "reddit", id: "abc123/def456", kind: "comment" }],
  ["https://redd.it/abc123", { provider: "reddit", id: "abc123" }],
  // LinkedIn
  ["https://www.linkedin.com/posts/someone_title-activity-7123456789012345678-AbCd", { provider: "linkedin", id: "activity:7123456789012345678" }],
  ["https://www.linkedin.com/feed/update/urn:li:share:7123456789012345678/", { provider: "linkedin", id: "share:7123456789012345678" }],
  ["https://www.linkedin.com/in/someone", null],
  // Spotify
  ["https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=abc", { provider: "spotify", id: "track/4cOdK2wGLETKBW3PvgPWqT", height: 152 }],
  ["https://open.spotify.com/intl-de/album/4aawyAB9vmqN3uQ7FjRGTy", { provider: "spotify", id: "album/4aawyAB9vmqN3uQ7FjRGTy", height: 352 }],
  ["https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M", { provider: "spotify", kind: "playlist" }],
  ["https://open.spotify.com/user/someone", null],
  // SoundCloud
  ["https://soundcloud.com/forss/flickermood", { provider: "soundcloud", id: "forss/flickermood", kind: "track" }],
  ["https://m.soundcloud.com/forss/sets/soulhack", { provider: "soundcloud", id: "forss/sets/soulhack", kind: "playlist" }],
  ["https://soundcloud.com/discover", null],
  // Apple Music
  ["https://music.apple.com/us/album/1989/1440935467", { provider: "apple-music", kind: "album", height: 450 }],
  ["https://music.apple.com/us/album/1989/1440935467?i=1440935808", { provider: "apple-music", id: "us/album/1989/1440935467?i=1440935808", height: 175 }],
  ["https://music.apple.com/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb", { provider: "apple-music", kind: "playlist" }],
  // Figma
  ["https://www.figma.com/design/AbCdEf1234567890/My-File?node-id=1-2", { provider: "figma", id: "design/AbCdEf1234567890/1-2" }],
  ["https://www.figma.com/file/AbCdEf1234567890/Old", { provider: "figma", id: "design/AbCdEf1234567890" }],
  ["https://www.figma.com/proto/AbCdEf1234567890/Flow", { provider: "figma", kind: "proto" }],
  // Code
  ["https://codepen.io/chriscoyier/pen/gfdDu", { provider: "codepen", id: "chriscoyier/gfdDu" }],
  ["https://codesandbox.io/s/new-abc12", { provider: "codesandbox", id: "new-abc12" }],
  ["https://codesandbox.io/p/sandbox/react-xyz12", { provider: "codesandbox", id: "react-xyz12" }],
  ["https://stackblitz.com/edit/angular", { provider: "stackblitz", id: "angular" }],
  ["https://gist.github.com/someone/aa5a315d61ae9438b18d", { provider: "gist", id: "someone/aa5a315d61ae9438b18d" }],
  ["https://gist.github.com/someone", null],
  // Google
  ["https://www.google.com/maps/place/Eiffel+Tower/@48.8583701,2.2944813,17z", { provider: "google-maps", id: "Eiffel Tower", kind: "place" }],
  ["https://www.google.com/maps/@48.8583701,2.2944813,15z", { provider: "google-maps", id: "48.8583701,2.2944813,15", kind: "view" }],
  ["https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d2624.9!2d2.29!3d48.85", { provider: "google-maps", kind: "embed" }],
  ["https://www.google.com/search?q=maps", null],
  ["https://docs.google.com/document/d/e/2PACX-1vQabcdefghijklmnopqrstuvwxyz/pub", { provider: "google-docs", id: "document/e/2PACX-1vQabcdefghijklmnopqrstuvwxyz" }],
  ["https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit#gid=0", { provider: "google-docs", id: "spreadsheets/1AbCdEfGhIjKlMnOpQrStUvWxYz012345" }],
  // Whiteboards, scheduling, forms
  ["https://miro.com/app/board/uXjVOabc123=/", { provider: "miro", id: "uXjVOabc123=" }],
  ["https://excalidraw.com/#json=abcDEF12345,keyKEYkey", { provider: "excalidraw", id: "json:abcDEF12345" }],
  ["https://excalidraw.com/", null],
  ["https://calendly.com/someone/30min", { provider: "calendly", id: "someone/30min" }],
  ["https://calendly.com/app/login", null],
  ["https://someone.typeform.com/to/AbCd1234", { provider: "typeform", id: "AbCd1234" }],
  // Anything else
  ["https://example.com/article", null],
  ["ftp://youtube.com/watch?v=dQw4w9WgXcQ", null],
  ["not a url", null],
];

describe("matchEmbed", () => {
  it.each(rows)("%s", (input, expected) => {
    const embed = matchEmbed(input);
    if (expected === null) expect(embed).toBeNull();
    else expect(embed).toMatchObject(expected);
  });

  it("knows at least 25 providers, each with docs and a CSP entry", () => {
    expect(defaultProviders.length).toBeGreaterThanOrEqual(25);
    for (const provider of defaultProviders) {
      expect(provider.docs.length, provider.name).toBeGreaterThan(0);
      expect(provider.docs.every((doc) => doc.startsWith("https://")), provider.name).toBe(true);
    }
    expect(new Set(defaultProviders.map((provider) => provider.name)).size).toBe(defaultProviders.length);
  });

  it("takes a provider list, so adding a provider is one object", () => {
    const peertube: EmbedProvider = {
      name: "peertube",
      label: "PeerTube",
      hosts: ["video.example.org"],
      match: (url) => (/^\/w\/[a-zA-Z0-9]+$/.test(url.pathname) ? { id: url.pathname.slice(3) } : null),
      frame: (embed) => ({ src: `https://video.example.org/videos/embed/${embed.id}`, allow: "fullscreen", sandbox: "allow-scripts", referrerPolicy: "no-referrer", aspect: 16 / 9 }),
      csp: { frame: ["https://video.example.org"], img: [] },
      docs: ["https://docs.joinpeertube.org/"],
    };
    const embed = matchEmbed("https://video.example.org/w/abc123", [peertube]);
    expect(embed).toMatchObject({ provider: "peertube", id: "abc123" });
    expect(embedFrame(embed!, {}, [peertube])?.src).toBe("https://video.example.org/videos/embed/abc123");
  });
});

describe("embedFrame", () => {
  const frameOf = (url: string, context = {}) => embedFrame(matchEmbed(url)!, context);

  it("uses youtube-nocookie with a start time and least permissions", () => {
    const frame = frameOf("https://youtu.be/dQw4w9WgXcQ?t=43");
    expect(frame).toMatchObject({ src: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&start=43", referrerPolicy: "strict-origin-when-cross-origin", aspect: 16 / 9 });
    expect(frame!.sandbox.split(" ")).not.toContain("allow-top-navigation");
    expect(frame!.sandbox.split(" ")).not.toContain("allow-forms");
  });

  it("builds a playlist frame", () => {
    expect(frameOf("https://www.youtube.com/playlist?list=PLC77007E23FF423C6")?.src).toBe("https://www.youtube-nocookie.com/embed?listType=playlist&list=PLC77007E23FF423C6&autoplay=1");
  });

  it("passes the embedding host to Twitch and needs one", () => {
    expect(frameOf("https://www.twitch.tv/monstercat")).toBeNull();
    expect(frameOf("https://www.twitch.tv/monstercat", { host: "docs.example.com" })?.src).toBe("https://player.twitch.tv/?channel=monstercat&parent=docs.example.com");
    expect(frameOf("https://www.twitch.tv/monstercat", { host: "evil.test&parent=x" })).toBeNull();
  });

  it("shows posts as cards, not frames", () => {
    for (const url of ["https://x.com/a/status/1", "https://bsky.app/profile/a.b/post/xyz", "https://www.reddit.com/r/ab/comments/abc/", "https://gist.github.com/aa5a315d61ae9438b18d"]) {
      expect(frameOf(url), url).toBeNull();
    }
  });

  it("starts Twitch videos with its 1h2m3s time format", () => {
    expect(frameOf("https://www.twitch.tv/videos/123456789?t=1h2m3s", { host: "docs.example.com" })?.src).toBe("https://player.twitch.tv/?video=v123456789&parent=docs.example.com&time=1h2m3s");
  });

  it("needs a key for Maps place links but not for Share > Embed links", () => {
    expect(frameOf("https://www.google.com/maps/place/Eiffel+Tower")).toBeNull();
    expect(frameOf("https://www.google.com/maps/place/Eiffel+Tower", { googleMapsKey: "AIzaSyA-abcdefghijklmnopqrstuvwxyz" })?.src).toBe(
      "https://www.google.com/maps/embed/v1/place?key=AIzaSyA-abcdefghijklmnopqrstuvwxyz&q=Eiffel%20Tower",
    );
    expect(frameOf("https://www.google.com/maps/embed?pb=!1m18!1m12")?.src).toBe("https://www.google.com/maps/embed?pb=!1m18!1m12");
  });

  it("frames only published Google Docs", () => {
    expect(frameOf("https://docs.google.com/document/d/e/2PACX-1vQabcdefghijklmnopqrstuvwxyz/pub")?.src).toBe("https://docs.google.com/document/d/e/2PACX-1vQabcdefghijklmnopqrstuvwxyz/pub?embedded=true");
    expect(frameOf("https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit")).toBeNull();
  });

  it("refuses ids from storage that don't fit the provider's format", () => {
    const stored = { provider: "youtube", id: 'x" onload="alert(1)', url: "https://www.youtube.com/" };
    expect(embedFrame(stored)).toBeNull();
    expect(embedFrame({ provider: "codepen", id: "../../evil/x", url: "https://codepen.io/" })).toBeNull();
    expect(embedFrame({ provider: "unknown", id: "a", url: "https://example.com/" })).toBeNull();
  });

  it("gives every frame a sandbox without allow-top-navigation and a referrer policy", () => {
    const urls = ["https://vimeo.com/76979871", "https://www.loom.com/share/0281766fa2d04bb788eaf19e65135184", "https://www.tiktok.com/@a/video/6718335390845095173", "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT", "https://soundcloud.com/forss/flickermood", "https://music.apple.com/us/album/1989/1440935467", "https://www.figma.com/design/AbCdEf1234567890/x", "https://codepen.io/a/pen/gfdDu", "https://codesandbox.io/s/new-abc12", "https://stackblitz.com/edit/angular", "https://miro.com/app/board/uXjVOabc123=/", "https://calendly.com/someone/30min", "https://form.typeform.com/to/AbCd1234", "https://www.linkedin.com/feed/update/urn:li:share:7123456789012345678/"];
    for (const url of urls) {
      const frame = frameOf(url, { host: "docs.example.com" });
      expect(frame, url).not.toBeNull();
      expect(frame!.src.startsWith("https://"), url).toBe(true);
      expect(frame!.sandbox, url).toContain("allow-scripts");
      expect(frame!.sandbox, url).not.toContain("allow-top-navigation");
      expect(frame!.referrerPolicy, url).toBe("strict-origin-when-cross-origin");
      expect(frame!.aspect !== undefined || frame!.height !== undefined, url).toBe(true);
    }
  });
});

describe("parseEmbedUrl", () => {
  it("refuses credentials, odd ports and other schemes", () => {
    expect(parseEmbedUrl("https://user:pass@example.com/")).toBeNull();
    expect(parseEmbedUrl("https://example.com:8080/")).toBeNull();
    expect(parseEmbedUrl("https://example.com:8080/", [8080])?.port).toBe("8080");
    expect(parseEmbedUrl("data:text/html,hi")).toBeNull();
    expect(parseEmbedUrl("  example.com/a  ")?.href).toBe("https://example.com/a");
  });
});

describe("readEmbedData", () => {
  it("keeps clean fields and drops unsafe ones", () => {
    const data = readEmbedData({
      provider: "youtube",
      id: "dQw4w9WgXcQ",
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      title: "  A‮title\u0000 with   space ",
      thumbnail: "javascript:alert(1)",
      avatar: "https://user:pw@example.com/a.png",
      width: -5,
      aspect: 1.5,
      extra: "dropped",
    });
    expect(data).toEqual({ provider: "youtube", id: "dQw4w9WgXcQ", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", title: "Atitle with space", aspect: 1.5 });
  });

  it("keeps ids with spaces and apostrophes; providers check their own formats", () => {
    const place = readEmbedData({ provider: "google-maps", id: "Macy's Herald Square", kind: "place", url: "https://www.google.com/maps/place/Macy's" });
    expect(place?.id).toBe("Macy's Herald Square");
    expect(embedFrame(place!, { googleMapsKey: "AIzaSyA-abcdefghijklmnopqrstuvwxyz" })?.src).toContain("q=Macy's%20Herald%20Square");
    expect(readEmbedData({ provider: "link", id: "a\u0000b", url: "https://example.com/" })?.id).toBe("");
  });

  it("returns null without a provider or an http(s) url", () => {
    expect(readEmbedData({ provider: "Bad Name", url: "https://example.com" })).toBeNull();
    expect(readEmbedData({ provider: "link", url: "javascript:alert(1)" })).toBeNull();
    expect(readEmbedData(null)).toBeNull();
  });

  it("round-trips through block attrs", () => {
    const embed = matchEmbed("https://youtu.be/dQw4w9WgXcQ?t=43")!;
    expect(readEmbedData(toBlockAttrs(embed))).toEqual(embed);
  });
});

describe("README", () => {
  it("lists every provider's CSP origins, oEmbed endpoint and docs", async () => {
    const { readFile } = await import("node:fs/promises");
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    for (const provider of defaultProviders) {
      for (const origin of [...provider.csp.frame, ...provider.csp.img, ...provider.docs, ...(provider.oembed === undefined ? [] : [provider.oembed])]) {
        expect(readme, `${provider.name}: ${origin}`).toContain(origin);
      }
    }
  });
});

// A UTF-16 cap can cut an emoji in half; encodeURIComponent throws on the lone half.
describe("strings that are not well-formed UTF-16", () => {
  const key = { googleMapsKey: "AIzaSyA-abcdefghijklmnopqrstuvwxyz" };
  const isWellFormed = (text: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

  it("are never made by a length cap in a matcher", () => {
    for (const url of [`https://www.google.com/maps/place/${"a".repeat(199)}😀`, `https://www.google.com/maps?q=${"a".repeat(199)}😀`]) {
      const embed = matchEmbed(url)!;
      expect(isWellFormed(embed.id)).toBe(true);
      expect(embed.id.length).toBeLessThanOrEqual(200);
      expect(() => embedFrame(embed, key)).not.toThrow();
      expect(embedFrame(embed, key)?.src).toContain(`q=${"a".repeat(199)}`);
    }
  });

  it("are refused in a stored block's id and text", () => {
    const data = readEmbedData({ provider: "google-maps", kind: "place", id: `${"a".repeat(199)}\uD83D`, url: "https://www.google.com/maps/place/x", title: "half \uDE00 emoji", description: "ok 😀" });
    expect(data).toEqual({ provider: "google-maps", kind: "place", id: "", url: "https://www.google.com/maps/place/x", description: "ok 😀" });
    expect(readEmbedData({ provider: "x", id: "1", url: "https://x.com/a/status/1", html: "<p>\uD800</p>" })?.html).toBeUndefined();
  });

  it("are never made by capLength, and cleanText replaces lone halves", () => {
    expect(capLength("a😀", 2)).toBe("a");
    expect(capLength("a😀", 3)).toBe("a😀");
    expect(capLength("abc", 2)).toBe("ab");
    expect(cleanText("x\uD83D y\uDE00")).toBe("x\uFFFD y\uFFFD");
  });

  it("never make embedFrame throw", () => {
    expect(() => embedFrame({ provider: "google-maps", kind: "place", id: "a\uD83D", url: "https://www.google.com/maps/place/x" }, key)).not.toThrow();
  });
});
