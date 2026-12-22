import { defineMolatEmbed, type MolatEmbed } from "@molat/embeds";

defineMolatEmbed();

// The token stays in the fragment, so it never reaches a server log.
const token = new URLSearchParams(location.hash.slice(1)).get("token");

const links = [
  "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "https://vimeo.com/76979871",
  "https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l",
  "https://en.wikipedia.org/wiki/Hypertext",
];

/** Whether molat-server answers here. It says in JSON what is wrong with a request for no image; a static host or a proxy with no server doesn't. */
async function hasMolatServer(): Promise<boolean> {
  const response = await fetch("/image").catch(() => null);
  return response?.headers.get("content-type")?.startsWith("application/json") ?? false;
}

const isServed = await hasMolatServer();
document.getElementById("no-server")!.hidden = isServed;
const list = document.getElementById("embeds")!;
for (const link of links) {
  const element = document.createElement("molat-embed") as MolatEmbed;
  if (isServed) element.imageSource = (url) => `/image?url=${encodeURIComponent(url)}`;
  else element.setAttribute("thumbnails", "none");
  if (isServed && token !== null) {
    element.setAttribute("unfurl", "/unfurl?doc=doc-1");
    element.unfurlHeaders = () => ({ authorization: `Bearer ${token}` });
  }
  element.setAttribute("src", link);
  list.append(element);
}
