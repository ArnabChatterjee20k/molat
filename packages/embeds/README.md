# @molat/embeds

Paste a URL, get an embed. Three parts:

- **Provider registry** (`src/providers/`): URL patterns → `EmbedAttrs`, the JSON a block stores. Runs anywhere, no network.
- **`<molat-embed>`** (`src/element.ts`): a click-to-load facade for players, a static card for posts and other pages. No provider script, frame or cookie loads until the reader clicks. Thumbnails and card images do load from provider CDNs by default; see [No third-party requests](#no-third-party-requests).
- **Server unfurl** (`@molat/embeds/server`): `unfurl(url)` and a Fetch handler that read oEmbed and OpenGraph from public addresses only.

```ts
import { defineMolatEmbed, matchEmbed } from "@molat/embeds";

defineMolatEmbed();
const embed = matchEmbed("https://youtu.be/dQw4w9WgXcQ?t=43");
// { provider: "youtube", id: "dQw4w9WgXcQ", kind: "video", start: 43, aspect: 1.777…, thumbnail: "https://i.ytimg.com/…", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=43s" }

const element = document.createElement("molat-embed");
element.embed = embed;
```

```html
<!-- Or from markup, with card data from your server -->
<molat-embed src="https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l" unfurl="/api/unfurl"></molat-embed>
```

```ts
// Server: any runtime with Request/Response and node:net (Node, Bun).
import { createUnfurlHandler, memoryCache } from "@molat/embeds/server";

const handleUnfurl = createUnfurlHandler({ cache: memoryCache() });
// GET /api/unfurl?url=https%3A%2F%2Fexample.com → EmbedData as JSON
```

When your endpoint answers 429 or 503 with a `Retry-After` of at most a minute (seconds or an HTTP date), the element asks once more after that delay, plus up to 2 s chosen at random so that a page full of embeds doesn't come back all at once. Any other status, a longer or unreadable `Retry-After`, or a second refusal leaves the link card. The retry is dropped when `src` or `embed` changes or the element leaves the page. An endpoint on another origin must send `Access-Control-Expose-Headers: Retry-After`, or the element can't read the delay and doesn't retry.

Store what `unfurl` returns in the block when the URL is pasted. The element then renders from the block alone, with no request and no layout shift.

## Adding a provider

One object:

```ts
import type { EmbedProvider } from "@molat/embeds";

export const peertube: EmbedProvider = {
  name: "peertube",
  label: "PeerTube",
  hosts: ["video.example.org"],
  match: (url) => (/^\/w\/[A-Za-z0-9]+$/.test(url.pathname) ? { id: url.pathname.slice(3), aspect: 16 / 9 } : null),
  frame: (embed) => ({ src: `https://video.example.org/videos/embed/${embed.id}`, allow: "fullscreen", sandbox: "allow-scripts allow-same-origin", referrerPolicy: "strict-origin-when-cross-origin", aspect: 16 / 9 }),
  csp: { frame: ["https://video.example.org"], img: [] },
  docs: ["https://docs.joinpeertube.org/"],
};
// matchEmbed(url, [...defaultProviders, peertube]); element.providers = [...defaultProviders, peertube];
```

`frame` must re-check `embed.id`: stored attrs are untrusted.

A built-in provider (one in `defaultProviders`) also needs a public sample link in `test-support/embed-providers/samples.ts`; a unit test fails without one. See [Checking that providers still work](#checking-that-providers-still-work).

If `match`, `frame`, a widget or `imageSource` throws, `<molat-embed>` shows the link card instead. After the call that failed has returned, it reports the error through `reportError` (or `console.error` where that is missing) and dispatches a bubbling `molat-embed-error` event with `detail: { error, src }`. A value that keeps failing is reported once in a row, so a listener can set `embed` again without looping.

## Privacy and safety defaults

- **Click to load.** Players show a thumbnail and a play button. No provider script, frame or cookie loads until the reader activates it. The thumbnail itself is an image from the provider (for YouTube, `i.ytimg.com`) unless you proxy or turn off images. YouTube uses `youtube-nocookie.com`; Vimeo gets `dnt=1`.
- **Sandboxed frames.** Every iframe has a `sandbox` with the fewest tokens the provider needs (never `allow-top-navigation`), an `allow` list per provider, `loading="lazy"` and `referrerpolicy="strict-origin-when-cross-origin"` (YouTube and Google Maps require a referrer; no provider gets the full page URL).
- **Reserved space.** The frame box has its aspect ratio or height before anything loads.
- **Posts are static cards.** X, Bluesky, Threads, Instagram, Reddit and Gist show author, avatar, text, media, date and a link, built from server-fetched oEmbed and OpenGraph data. The official widget is opt-in (`<molat-embed widgets>`). It runs in a `srcdoc` frame without `allow-same-origin`, under its own CSP that allows only that provider's scripts and frames, plus one first-party script that reports the content's height (see [Widget height](#widget-height)).
- **Text is text.** Every string is cleaned (control and bidi-override characters removed, length capped) and rendered with `textContent`. URLs must be http(s) without credentials. Provider HTML is kept only for providers with a widget, and only ever shown in the sandboxed `srcdoc` frame.
- **Images.** Thumbnails, avatars and media load with `referrerpolicy="no-referrer"`. That hides your page from the image host, but the host still sees the reader's IP address.

### No third-party requests

By default, the facade and cards load their images straight from provider CDNs as soon as they render. For a page that makes no third-party request before a click, pick one:

- **Proxy images.** Set `element.imageSource = (url) => "/img?u=" + encodeURIComponent(url)` to serve them from your own origin.
- **No images.** `<molat-embed thumbnails="none">` loads no images. Players show the play button and caption on a plain backdrop, and cards show text only.

Posts are cards in both modes; the opt-in `widgets` attribute loads provider scripts and is not part of this mode.

## Widget height

An opt-in widget's frame takes the height of its content. Its `srcdoc` carries one first-party script, allowed by hash (`WIDGET_SIZE_SCRIPT_HASH`), which posts `{ type: "molat-embed-size", height }` to the page whenever the document's height changes. The message holds only a number.

- `<molat-embed>` accepts the message only from its own widget frame, and only with a finite number. It clamps the height to 80–4000 px and sets it at once, with no animation.
- Each new height is dispatched as a bubbling, composed `molat-embed-resize` event with `detail: { height }`. Store it in the block's `height`: the frame starts at `embed.height`, else at the last height seen for that URL on the page (up to 500 URLs), else 560 px, so a widget seen before loads without shifting the page.
- Readers see the widget at different widths, so they can report different heights for the same post. If every reader saves each `molat-embed-resize` to the shared block, the stored height can flip between their values. Save it from one reader only (for example the one who inserted the embed), or only when no height is stored yet.

## Server unfurl

`unfurl(url, options)` returns `EmbedData`. For a known provider it calls the provider's oEmbed endpoint and reads the page head when that adds something (avatar, a title for providers without oEmbed). For any other URL it reads OpenGraph and Twitter Card tags and follows `<link rel="alternate" type="application/json+oembed">` discovery. Short links that answer with an HTTP redirect (e.g. maps.app.goo.gl, vm.tiktok.com) are followed until a redirect reaches a provider URL; a short link that redirects with JavaScript stays a link card.

Every request:

- resolves the host itself and refuses it unless **every** address is public: private, loopback, link-local (incl. 169.254.169.254), shared, reserved, documentation and multicast ranges, in IPv4 and IPv6, including IPv4-mapped (`::ffff:10.0.0.1`), NAT64 and 6to4 forms;
- connects to the address it checked (no second lookup that could return a different answer);
- follows redirects by hand, at most 5, checking each hop again;
- allows ports 80 and 443 only;
- shares one deadline (5 s) across all hops, reads at most 1 MB (only the head of a longer HTML page), and checks the content type;
- sends no cookies or credentials.

Options: `cache` (any `{ get, set(key, value, ttlSeconds) }`; `memoryCache(maxEntries, now, maxBytes)` for one process, bounded by entries and by bytes), `ttlSeconds` (default one day), `timeoutMs`, `maxBytes`, `maxRedirects`, `ports`, `accessTokens` (oEmbed tokens by provider name, e.g. `{ instagram: "…" }`), `providers`, `signal` (stops the unfurl early), and for tests `resolve` and `isAllowedAddress`.

Errors are `UnfurlError` with a `code`: `invalid-url`, `blocked-address`, `blocked-port`, `too-many-redirects`, `blocked-redirect` (`fetchImage` with `followsRedirect` only), `timeout`, `too-large`, `unsupported-content`, `upstream-status`, `network`. The handler answers 400 for the first three, 504 for timeouts and 502 otherwise.

`createUnfurlHandler` has no caller checks or rate limits; mount it only behind your own. An open unfurl endpoint is a fetch proxy for anyone who finds it.

### With molat-server

molat-server serves `GET /unfurl?doc=<documentId>&url=<page>` with these checks:

- **Signed-in callers only.** The caller needs `Authorization: Bearer <token>`, the same token that opens `/collab/<documentId>`. Any access level will do, because readers' clients unfurl stored links too.
- **Rate limits.** Each fetch costs one token from the actor's budget, then one from the caller's address budget. The actor's is checked first, so an actor who is over budget and keeps retrying spends only its own tokens. An address is an IPv4 address or an IPv6 /64.
- **Free repeats.** A URL that is cached, or already being fetched for someone else, costs nothing.
- **Fair queueing.** At most 16 fetches run at once, at most 4 of them for one actor. Each actor waits in its own line, and a freed slot goes to the actor with the fewest fetches running, so one actor's slow URLs never hold everyone else up.
- **Bounded waiting.** An actor may have 64 unfurls running or waiting, and an address 256, so several people behind one office NAT can open documents full of new links at the same moment. Filling the server-wide queue of 1,024 takes at least four addresses with four actors each. When the queue is full, a caller whose line is shorter than the longest still gets in, and a request of the longest line gets 503 instead: one that nobody else is waiting for if there is one, and the newest of those. A request that waits 10 s without a slot gets 503.
- **Cancellation.** When the client disconnects, its queued unfurl is dropped, and a running fetch nobody else is waiting for is aborted.
- **Refusals:**

  | Status | When | Body |
  | --- | --- | --- |
  | 401 | No token, or a token that doesn't authorize `doc` | — |
  | 429 | A budget is used up | `{ "error": "rate-limited", "limit": "actor" \| "address" }`, with `Retry-After` |
  | 429 | Too many unfurls in progress | `{ "error": "too-many-in-progress", "limit": "actor" \| "address" }`, with `Retry-After` |
  | 503 | The server's line is full, or this request made way for another in a full line | Sent with `Retry-After` of the queue limit (10 s, never over 60 s): by then everything waiting now has run or been refused |
  | 503 | The request waited 10 s | Sent with `Retry-After` |

  `<molat-embed>` retries a 429 or 503 once, after the `Retry-After` it was given.

- **Metrics.** `/metrics` counts every request by how it ended, in `molat_unfurl_requests_total{result}`.

**Serve `/unfurl` on the page's own origin**, through the same reverse proxy as the app (or the dev server's proxy). The element sends the token in an `Authorization` header. A cross-origin request with that header needs a CORS preflight, and molat-server deliberately answers none: same-origin keeps the token away from other origins, and leaves no CORS allowlist to misconfigure. Mounted on another origin, the request is blocked and the element shows the plain link card.

On the page, the element sends the token:

```html
<molat-embed unfurl="/unfurl?doc=doc-1" src="https://example.com/post"></molat-embed>
<script type="module">
  document.querySelector("molat-embed").unfurlHeaders = () => ({ authorization: `Bearer ${currentToken()}` });
</script>
```

Settings, as environment variables:

| Variable | Meaning | Default |
| --- | --- | --- |
| `MOLAT_UNFURL` | `off` removes the route | `on` |
| `MOLAT_UNFURL_ACTOR_PER_SECOND` | Tokens each actor gains per second | 2 |
| `MOLAT_UNFURL_ACTOR_BURST` | Most tokens an actor can hold | 60 |
| `MOLAT_UNFURL_ADDRESS_PER_SECOND` | Tokens each address gains per second | 10 |
| `MOLAT_UNFURL_ADDRESS_BURST` | Most tokens an address can hold | 300 |
| `MOLAT_UNFURL_MAX_CONCURRENT` | Fetches at once | 16 |
| `MOLAT_UNFURL_MAX_RUNNING_PER_ACTOR` | Fetches one actor runs at once | 4 |
| `MOLAT_UNFURL_MAX_QUEUED` | Fetches waiting, server-wide | 1024 |
| `MOLAT_UNFURL_MAX_IN_PROGRESS_PER_ACTOR` | Fetches one actor has running or waiting | 64 |
| `MOLAT_UNFURL_MAX_IN_PROGRESS_PER_ADDRESS` | Fetches one address has running or waiting. Lower it if one address often brings very many people with slow links: at 256 they can make a reader elsewhere wait past the 10 s queue limit | 256 |
| `MOLAT_UNFURL_QUEUE_SECONDS` | Longest wait for a slot | 10 |
| `MOLAT_UNFURL_CACHE_ENTRIES` | Cached results (at most 100000) | 10000 |
| `MOLAT_UNFURL_CACHE_BYTES` | Memory the cache may hold, counted as UTF-16 JSON | 33554432 (32 MiB) |
| `MOLAT_UNFURL_CACHE_SECONDS` | How long a result is kept | 86400 |
| `MOLAT_TRUSTED_PROXIES` | How many proxies in front of the server set `X-Forwarded-For` | 0 |

`MOLAT_TRUSTED_PROXIES` is 0 by default, so the address is the socket's peer and a client can't choose its own budget by writing the header. Behind one reverse proxy, set it to 1.

### Images from your own origin

molat-server also serves `GET /image?url=<image>`. Point the element at it, and readers' browsers never contact provider image hosts or the sites link cards point to:

```js
element.imageSource = (url) => "/image?url=" + encodeURIComponent(url);
```

An `<img>` can't send a token, so the route limits *what* it fetches rather than *who* asks:

- **Only known images.** It serves images on a provider's declared image hosts (the `img-src` column below, over https on the default port), and the thumbnail, image and avatar of an `/unfurl` answer, for `MOLAT_IMAGE_CACHE_SECONDS` after that answer. Any other URL gets 404 without a fetch.
  - A provider-host image may redirect only to another provider image host; a redirect anywhere else gets 404. Images from an `/unfurl` answer follow redirects, since a signed-in caller chose them.
  - The list of `/unfurl` images lives in each server process's memory. A restart empties it, and with several instances each has its own, so `/image` answers 404 for an image another instance unfurled. Run one instance, route a document's readers to the same instance, or have the client unfurl again when an image fails. An app that stores `EmbedData` and never unfurls again loses its card images once they expire.
- **The same address checks as `/unfurl`.** Every fetch goes through `fetchPublic`: no private, loopback or metadata addresses, on any redirect.
- **Only raster images, checked by their declared type and their bytes.** The upstream `Content-Type` must be PNG, JPEG, GIF, WebP or AVIF, and so must the first bytes; the answer's type comes from the bytes. HTML and SVG are refused (415), and so is an image served with a generic type such as `application/octet-stream` or with no `Content-Type`.
  - The size declared in the header must be readable, at most 16,384 pixels a side and `MOLAT_IMAGE_MAX_PIXELS` in all (413).
  - The body may be at most `MOLAT_IMAGE_MAX_BYTES` (413).
  - A GIF's size counts its first frame where that frame reaches past the logical screen, as browsers draw it. An AVIF's widest and tallest images are both held to the caps.
  - Animated AVIF (the `avis` brand, or a `moov` track) is refused, since its frame sizes live outside the header read here. So is an AVIF with more than 64 boxes on a level or a malformed box.
  - Reading the header is bounded work, tested against hostile files.
- **Inert answers.** Upstream headers are never copied. Answers carry the checked type, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` and `Referrer-Policy: no-referrer`.
- **Limits.** Each address (IPv4, or an IPv6 /64) has a budget, and fetches are queued fairly across addresses, as for `/unfurl`.
  - Cached images and images already being fetched cost nothing.
  - A client that disconnects drops its fetch, unless another client is waiting for it.
  - Refusals are 429 (budget, or too many in progress) and 503 (queue full, or waited too long), with `Retry-After`. Fetch failures are 400, 413, 415, 502 or 504.
- **Failed images disappear.** `<molat-embed>` removes an image that fails to load, so a refusal shows no broken-image icon.

| Variable | Meaning | Default |
| --- | --- | --- |
| `MOLAT_IMAGES` | `off` removes the route | `on` |
| `MOLAT_IMAGE_ADDRESS_PER_SECOND` | Tokens each address gains per second | 20 |
| `MOLAT_IMAGE_ADDRESS_BURST` | Most tokens an address can hold | 600 |
| `MOLAT_IMAGE_MAX_CONCURRENT` | Fetches at once | 16 |
| `MOLAT_IMAGE_MAX_RUNNING_PER_ADDRESS` | Fetches one address runs at once | 4 |
| `MOLAT_IMAGE_MAX_QUEUED` | Fetches waiting, server-wide | 512 |
| `MOLAT_IMAGE_MAX_IN_PROGRESS_PER_ADDRESS` | Fetches one address has running or waiting | 64 |
| `MOLAT_IMAGE_QUEUE_SECONDS` | Longest wait for an image, queue and fetch together | 10 |
| `MOLAT_IMAGE_MAX_BYTES` | Largest image fetched | 5242880 (5 MiB) |
| `MOLAT_IMAGE_MAX_PIXELS` | Most pixels an image may declare | 40000000 |
| `MOLAT_IMAGE_CACHE_BYTES` | Memory the image cache may hold | 67108864 (64 MiB) |
| `MOLAT_IMAGE_CACHE_SECONDS` | How long images stay cached, and images from `/unfurl` stay allowed | 86400 |

## Checking that providers still work

Providers move their endpoints, players and script hosts. From the repo root, `npm run check:embeds` asks each built-in provider about one public item and compares the answers with its definition. It uses the network, so it is not part of `npm test`.

| Check | Runs for providers with | Passes when |
| --- | --- | --- |
| `oembed` | `oembed` | The endpoint answers JSON with fields unfurl reads; its thumbnail is on a `csp.img` host; its frames and scripts are on hosts the definition allows |
| `script` | `widget` | Each script in the widget's markup answers as JavaScript, still on a `widget.scriptSrc` host after redirects |
| `frame` | `frame` | The frame URL answers with a page, still on a `csp.frame` host after redirects |
| `page` | none of these | The item's own page answers |

Each line of the table has one status:

- `matches`: as the definition says.
- `changed`: the provider answered, but not as the definition says. Look before editing the definition: a 404 can mean that the sample was deleted, and a web page instead of JSON can be a bot check.
- `refused`: the provider turned the check away (403, 429, 451 or LinkedIn's 999), as many do for automated clients. This says nothing about the embed.
- `unreachable`: no usable answer: a network error, a timeout or a 5xx, twice in a row. A retired host looks the same, so look into one that stays unreachable while others answer.
- `no-sample`: the provider has no sample link, or its sample no longer fits its definition.

| Exit code | Meaning |
| --- | --- |
| 0 | Nothing changed and everything was reached. Providers that refused are listed but don't fail the check |
| 1 | At least one provider is `changed` or `no-sample` |
| 2 | Nothing is known to have changed, but something was unreachable, or no provider matched at all (a blocked network, for example) |
| 3 | The check itself failed |

`npm run check:embeds -- --json report.json` also writes the results as JSON.

It can't see what a browser would: a player that answers 200 with an error message, or headers that forbid framing, still count as `matches`.

## Content-Security-Policy

What your page's CSP needs for each provider. Only list the providers you enable.

| Provider | Shows as | oEmbed | frame-src | img-src | Docs |
| --- | --- | --- | --- | --- | --- |
| YouTube | frame | `https://www.youtube.com/oembed` | `https://www.youtube-nocookie.com` | `https://i.ytimg.com` | [1](https://developers.google.com/youtube/player_parameters) [2](https://support.google.com/youtube/answer/171780) |
| Vimeo | frame | `https://vimeo.com/api/oembed.json` | `https://player.vimeo.com` | `https://i.vimeocdn.com` | [1](https://developer.vimeo.com/api/oembed/videos) [2](https://help.vimeo.com/hc/en-us/articles/12426260232977) |
| Loom | frame | `https://www.loom.com/v1/oembed` | `https://www.loom.com` | `https://cdn.loom.com` | [1](https://dev.loom.com/docs/embed-sdk/api) [2](https://oembed.com/providers.json) |
| Twitch | frame (needs `host`) | - | `https://player.twitch.tv` `https://clips.twitch.tv` | `https://static-cdn.jtvnw.net` | [1](https://dev.twitch.tv/docs/embed/video-and-clips/) |
| TikTok | frame | `https://www.tiktok.com/oembed` | `https://www.tiktok.com` | `https://*.tiktokcdn.com` `https://*.tiktokcdn-us.com` | [1](https://developers.tiktok.com/doc/embed-player) [2](https://developers.tiktok.com/doc/embed-videos) |
| X | card; widget opt-in | `https://publish.x.com/oembed` | - | `https://pbs.twimg.com` `https://abs.twimg.com` | [1](https://docs.x.com/x-for-websites/oembed-api) |
| Bluesky | card; widget opt-in | `https://embed.bsky.app/oembed` | - | `https://cdn.bsky.app` | [1](https://docs.bsky.app/docs/advanced-guides/oembed) |
| Threads | card; widget opt-in | `https://graph.threads.com/v1.0/oembed` | - | `https://*.cdninstagram.com` `https://*.fbcdn.net` | [1](https://developers.facebook.com/docs/threads/tools-and-resources/embed-a-threads-post) [2](https://developers.facebook.com/docs/threads/changelog) |
| Instagram | card; widget opt-in | `https://graph.facebook.com/v27.0/instagram_oembed` | - | `https://*.cdninstagram.com` `https://*.fbcdn.net` | [1](https://developers.facebook.com/docs/instagram-platform/oembed) [2](https://developers.facebook.com/blog/post/2026/06/15/tokenless-access-to-meta-oembed-apis/) |
| Reddit | card; widget opt-in | `https://www.reddit.com/oembed` | - | `https://*.redd.it` `https://*.redditmedia.com` | [1](https://oembed.com/providers.json) |
| LinkedIn | frame | - | `https://www.linkedin.com` | `https://media.licdn.com` | [1](https://www.linkedin.com/help/linkedin/answer/a522537) |
| Spotify | frame | `https://open.spotify.com/oembed` | `https://open.spotify.com` | `https://i.scdn.co` `https://image-cdn-ak.spotifycdn.com` `https://image-cdn-fa.spotifycdn.com` | [1](https://developer.spotify.com/documentation/embeds) [2](https://developer.spotify.com/documentation/embeds/reference/oembed) |
| SoundCloud | frame | `https://soundcloud.com/oembed` | `https://w.soundcloud.com` | `https://i1.sndcdn.com` | [1](https://developers.soundcloud.com/docs/api/html5-widget) [2](https://oembed.com/providers.json) |
| Apple Music | frame | - | `https://embed.music.apple.com` | `https://*.mzstatic.com` | [1](https://support.apple.com/guide/music-web/apdm0783785d/web) |
| Figma | frame | `https://www.figma.com/api/oembed` | `https://embed.figma.com` | `https://*.figma.com` | [1](https://developers.figma.com/docs/embeds/embed-figma-file/) |
| CodePen | frame | `https://codepen.io/api/oembed` | `https://codepen.io` `https://cdpn.io` | `https://shots.codepen.io` `https://assets.codepen.io` | [1](https://blog.codepen.io/documentation/embedded-pens/) [2](https://oembed.com/providers.json) |
| CodeSandbox | frame | `https://codesandbox.io/oembed` | `https://codesandbox.io` `https://*.csb.app` | `https://codesandbox.io` | [1](https://codesandbox.io/docs/learn/sandboxes/embedding) [2](https://oembed.com/providers.json) |
| StackBlitz | frame | - | `https://stackblitz.com` `https://*.stackblitz.io` `https://*.webcontainer.io` | - | [1](https://developer.stackblitz.com/guides/integration/embedding) |
| GitHub Gist | card; widget opt-in | - | - | - | [1](https://docs.github.com/en/get-started/writing-on-github/editing-and-sharing-content-with-gists/creating-gists) |
| Google Maps | frame (place/view links need a key) | - | `https://www.google.com` | - | [1](https://developers.google.com/maps/documentation/embed/embedding-map) |
| Google Docs | frame (published files), else card | - | `https://docs.google.com` | - | [1](https://support.google.com/docs/answer/183965) |
| Miro | frame | `https://miro.com/api/v1/oembed` | `https://miro.com` | - | [1](https://developers.miro.com/docs/miro-live-embed-with-a-direct-link) [2](https://developers.miro.com/docs/oembed-live-embed) |
| Excalidraw | card | - | - | - | [1](https://github.com/excalidraw/excalidraw#readme) |
| Calendly | frame | - | `https://calendly.com` | - | [1](https://calendly.com/help/how-to-embed-calendly-with-an-iframe) [2](https://calendly.com/help/advanced-calendly-embed-for-developers) |
| Typeform | frame | - | `https://form.typeform.com` | - | [1](https://help.typeform.com/hc/en-us/articles/4404417003156-Troubleshooting-embedded-forms) [2](https://www.typeform.com/developers/embed/custom-embed/) |

All built-in providers together:

```
frame-src https://www.youtube-nocookie.com https://player.vimeo.com https://www.loom.com https://player.twitch.tv https://clips.twitch.tv https://www.tiktok.com https://www.linkedin.com https://open.spotify.com https://w.soundcloud.com https://embed.music.apple.com https://embed.figma.com https://codepen.io https://cdpn.io https://codesandbox.io https://*.csb.app https://stackblitz.com https://*.stackblitz.io https://*.webcontainer.io https://www.google.com https://docs.google.com https://miro.com https://calendly.com https://form.typeform.com;
img-src 'self' https://i.ytimg.com https://i.vimeocdn.com https://cdn.loom.com https://static-cdn.jtvnw.net https://*.tiktokcdn.com https://*.tiktokcdn-us.com https://pbs.twimg.com https://abs.twimg.com https://cdn.bsky.app https://*.cdninstagram.com https://*.fbcdn.net https://*.redd.it https://*.redditmedia.com https://media.licdn.com https://i.scdn.co https://image-cdn-ak.spotifycdn.com https://image-cdn-fa.spotifycdn.com https://i1.sndcdn.com https://*.mzstatic.com https://*.figma.com https://shots.codepen.io https://assets.codepen.io https://codesandbox.io;
```

If you proxy images through `imageSource`, for example to molat-server's `/image`, `img-src 'self'` is enough. Card images also come from any site a link card points to; without a proxy that needs `img-src https:`.

**Opt-in widgets.** A `srcdoc` frame inherits the embedding page's CSP, so turning on `widgets` also needs the provider's script and frame origins in your `script-src` and `frame-src`: `https://platform.x.com https://platform.twitter.com` (X), `https://embed.bsky.app` (Bluesky), `https://www.threads.com https://www.threads.net` (Threads), `https://www.instagram.com` (Instagram), `https://embed.reddit.com` (Reddit), `https://gist.github.com` plus `style-src https://github.githubassets.com` (Gist). The script hosts for X, Bluesky and Reddit match the markup their oEmbed endpoints return as of December 2026. Add the widget size script's hash too, `WIDGET_SIZE_SCRIPT_HASH` (quoted, e.g. `'sha256-…'`), or widgets keep their starting height.

## Notes per provider

- **Twitch** refuses to play without `parent=<your host>`. `<molat-embed>` sends the page's hostname, or the `host` attribute.
- **Google Maps** links to a place or a map view need a Maps Embed API key (`element.context = { googleMapsKey }`); without one they show as cards. "Share → Embed a map" URLs (`/maps/embed?pb=…`) need no key.
- **Google Docs, Sheets and Slides** show in a frame only when published with "Publish to the web" (`/d/e/…` links). Other links show as cards: a private file would only show a sign-in page.
- **Threads and Instagram** oEmbed work without a token since 2026; pass `accessTokens` for higher rate limits.
- **LinkedIn and Apple Music** document their embeds only as the "Embed this post" / "Copy Embed Code" menus. The frame URLs here are the ones those menus produce.
- **Excalidraw** has no embed; shareable links show as cards. Neither `<molat-embed>` nor unfurl sends the link fragment (scene id and key) to any server; it stays in the stored URL so the link keeps working.
- **Typeform** recommends its embed SDK; the plain iframe works and we add `disable-auto-focus=true` so the form doesn't take focus on load.
