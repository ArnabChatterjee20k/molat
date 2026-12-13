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

const list = document.getElementById("embeds")!;
for (const link of links) {
  const element = document.createElement("molat-embed") as MolatEmbed;
  element.imageSource = (url) => `/image?url=${encodeURIComponent(url)}`;
  if (token !== null) {
    element.setAttribute("unfurl", "/unfurl?doc=doc-1");
    element.unfurlHeaders = () => ({ authorization: `Bearer ${token}` });
  }
  element.setAttribute("src", link);
  list.append(element);
}
