/**
 * One public item per built-in provider, by provider name: the link a person would paste.
 * Prefer items the provider itself published or uses in its docs, since those stay up longest.
 */
export const sampleLinks: ReadonlyMap<string, string> = new Map([
  // "Me at the zoo", the first YouTube video.
  ["youtube", "https://www.youtube.com/watch?v=jNQXAC9IVRw"],
  // Vimeo's own video about its player, used throughout its docs.
  ["vimeo", "https://vimeo.com/76979871"],
  // Widely used as the example link for Loom embeds.
  ["loom", "https://www.loom.com/share/0281766fa2d04bb788eaf19e65135184"],
  // Twitch's own channel.
  ["twitch", "https://www.twitch.tv/twitch"],
  // The example in TikTok's oEmbed docs.
  ["tiktok", "https://www.tiktok.com/@scout2015/video/6718335390845095173"],
  // The US Department of the Interior's post from X's oEmbed docs.
  ["x", "https://x.com/Interior/status/463440424141459456"],
  // Bluesky's own account.
  ["bluesky", "https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l"],
  // Meta's own post, the example in the Threads oEmbed docs.
  ["threads", "https://www.threads.com/@meta/post/DDzbnVKx57R"],
  // The example in Instagram's oEmbed docs.
  ["instagram", "https://www.instagram.com/p/fA9uwTtkSN/"],
  // "test post please ignore", among Reddit's best-known posts.
  ["reddit", "https://www.reddit.com/r/pics/comments/92dd8/test_post_please_ignore/"],
  // A public post from a published embed example; LinkedIn documents no sample of its own.
  ["linkedin", "https://www.linkedin.com/feed/update/urn:li:share:7062468045780230144/"],
  // "Never Gonna Give You Up" by Rick Astley.
  ["spotify", "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT"],
  // A SoundCloud founder's track, the example in its oEmbed docs.
  ["soundcloud", "https://soundcloud.com/forss/flickermood"],
  // Apple's own "Today's Hits" playlist.
  ["apple-music", "https://music.apple.com/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb"],
  // Figma's public sample file.
  ["figma", "https://www.figma.com/file/LKQ4FJ4bTnCSjedbRpk931/Sample-File"],
  // The CodePen example in the oembed.com provider list.
  ["codepen", "https://codepen.io/gingerdude/pen/JXwgdK"],
  // CodeSandbox's React starter.
  ["codesandbox", "https://codesandbox.io/s/new"],
  // StackBlitz's Angular starter.
  ["stackblitz", "https://stackblitz.com/edit/angular"],
  // GitHub's mascot account.
  ["gist", "https://gist.github.com/octocat/6cad326836d38bd3a7ae"],
  // "Share > Embed a map" for the Googleplex: the only kind of map link that needs no key.
  ["google-maps", "https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3168.6!2d-122.0840575!3d37.4220656!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x808fba02425dad8f%3A0x6c296c66619367e0!2sGoogleplex!5e0!3m2!1sen!2sus"],
  // Published slides from the Pitchdeck docs. Only published files show in a frame, and Google offers no sample.
  ["google-docs", "https://docs.google.com/presentation/d/e/2PACX-1vTxJhs1SMd4q3t78e-n8-cwAYEVgOrEHMDl-xCkTUCJJbObv6syRsuYjjIWYPGmiTTk8944Uz_6RzB8/pub"],
  // The board in Miro's oEmbed docs.
  ["miro", "https://miro.com/app/board/uXjVPZH3NrA=/"],
  // A made-up scene: the part after "#" is never sent, so only Excalidraw's page is checked.
  ["excalidraw", "https://excalidraw.com/#json=sample0000,sample0000"],
  // The example page the Jetpack plugin's authors keep for their Calendly block.
  ["calendly", "https://calendly.com/wordpresscom/jetpack-block-example"],
  // The form in the demos of Typeform's own embed library.
  ["typeform", "https://form.typeform.com/to/HLjqXS5W"],
]);
