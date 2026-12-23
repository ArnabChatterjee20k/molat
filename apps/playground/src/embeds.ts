import { defineMolatEmbed, type MolatEmbed } from "@molat/embeds";

/** Whether this build is for a host that never has molat-server, such as the website; set in vite.config.ts. */
declare const MOLAT_WITHOUT_SERVER: boolean;

defineMolatEmbed();

// The token stays in the fragment, so it never reaches a server log.
const token = new URLSearchParams(location.hash.slice(1)).get("token");

const links = [
  "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "https://vimeo.com/76979871",
  "https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l",
  "https://en.wikipedia.org/wiki/Hypertext",
];

/**
 * Whether molat-server serves this route. It says in JSON what is wrong with a request that names no page or image. A
 * static host, a proxy with no server, or a server with the route turned off doesn't.
 * A build for a host without the server asks nothing: the browser would log each missing route as an error.
 */
async function isServed(route: "/image" | "/unfurl"): Promise<boolean> {
  if (MOLAT_WITHOUT_SERVER) return false;
  const response = await fetch(route).catch(() => null);
  return response?.headers.get("content-type")?.startsWith("application/json") ?? false;
}

const hasImages = await isServed("/image");
const hasServer = hasImages || (await isServed("/unfurl"));
document.getElementById("no-server")!.hidden = hasServer;
document.getElementById("images-off")!.hidden = hasImages || !hasServer;
const list = document.getElementById("embeds")!;
for (const link of links) {
  const element = document.createElement("molat-embed") as MolatEmbed;
  if (hasImages) element.imageSource = (url) => `/image?url=${encodeURIComponent(url)}`;
  else element.setAttribute("thumbnails", "none");
  if (hasServer && token !== null) {
    element.setAttribute("unfurl", "/unfurl?doc=doc-1");
    element.unfurlHeaders = () => ({ authorization: `Bearer ${token}` });
  }
  element.setAttribute("src", link);
  list.append(element);
}
