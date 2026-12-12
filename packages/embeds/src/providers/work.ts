// Design, code, documents, maps, whiteboards, scheduling and forms.
import { APP_SANDBOX, PLAYER_SANDBOX, REFERRER_POLICY, isHostname, pathSegments, type EmbedProvider } from "../provider.ts";
import { capLength } from "../text.ts";

const CODE_SANDBOX = `${APP_SANDBOX} allow-modals`;

const FIGMA_ID = /^(design|proto|board|slides|deck)\/([A-Za-z0-9]{10,64})(?:\/(\d{1,10}-\d{1,10}))?$/;

export const figma: EmbedProvider = {
  name: "figma",
  label: "Figma",
  hosts: ["figma.com"],
  match(url) {
    if (url.hostname !== "www.figma.com" && url.hostname !== "figma.com" && url.hostname !== "embed.figma.com") return null;
    const [type, key] = pathSegments(url);
    const kind = type === "file" ? "design" : type;
    const node = url.searchParams.get("node-id")?.replace(":", "-");
    const id = `${kind}/${key}${node !== undefined && /^\d{1,10}-\d{1,10}$/.test(node) ? `/${node}` : ""}`;
    if (!FIGMA_ID.test(id)) return null;
    return { id, kind: kind!, aspect: 16 / 9, url: `https://www.figma.com/${kind}/${key}${node === undefined ? "" : `?node-id=${node}`}` };
  },
  frame(embed, context) {
    const parts = FIGMA_ID.exec(embed.id);
    const host = context.appName ?? "molat";
    if (parts === null || !/^[a-z0-9-]{1,40}$/.test(host)) return null;
    const node = parts[3] === undefined ? "" : `&node-id=${parts[3]}`;
    return { src: `https://embed.figma.com/${parts[1]}/${parts[2]}?embed-host=${host}${node}`, allow: "fullscreen; clipboard-write", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY, aspect: 16 / 9 };
  },
  oembed: "https://www.figma.com/api/oembed",
  csp: { frame: ["https://embed.figma.com"], img: ["https://*.figma.com"] },
  docs: ["https://developers.figma.com/docs/embeds/embed-figma-file/"],
};

const CODEPEN_ID = /^([A-Za-z0-9_-]{1,50})\/([A-Za-z0-9]{3,20})$/;

export const codepen: EmbedProvider = {
  name: "codepen",
  label: "CodePen",
  hosts: ["codepen.io"],
  match(url) {
    const [user, type, pen] = pathSegments(url);
    if (!["pen", "embed", "full", "details", "debug"].includes(type ?? "")) return null;
    const id = `${user}/${pen}`;
    return CODEPEN_ID.test(id) ? { id, kind: "pen", height: 400, url: `https://codepen.io/${id.replace("/", "/pen/")}` } : null;
  },
  frame(embed) {
    const parts = CODEPEN_ID.exec(embed.id);
    if (parts === null) return null;
    // "Change /pen/ in your Pen's URL to /embed/."
    return { src: `https://codepen.io/${parts[1]}/embed/${parts[2]}`, allow: "clipboard-write; fullscreen", sandbox: CODE_SANDBOX, referrerPolicy: REFERRER_POLICY, height: 400 };
  },
  oembed: "https://codepen.io/api/oembed",
  csp: { frame: ["https://codepen.io", "https://cdpn.io"], img: ["https://shots.codepen.io", "https://assets.codepen.io"] },
  docs: ["https://blog.codepen.io/documentation/embedded-pens/", "https://oembed.com/providers.json"],
};

const SANDBOX_ID = /^[a-z0-9-]{3,100}$/;

export const codesandbox: EmbedProvider = {
  name: "codesandbox",
  label: "CodeSandbox",
  hosts: ["codesandbox.io"],
  match(url) {
    const segments = pathSegments(url);
    const id = segments[0] === "s" || segments[0] === "embed" ? segments[1] : segments[0] === "p" && (segments[1] === "sandbox" || segments[1] === "devbox") ? segments[2] : undefined;
    return id !== undefined && SANDBOX_ID.test(id) ? { id, kind: "sandbox", height: 500, url: `https://codesandbox.io/s/${id}` } : null;
  },
  frame(embed) {
    if (!SANDBOX_ID.test(embed.id)) return null;
    return { src: `https://codesandbox.io/embed/${embed.id}`, allow: "clipboard-write", sandbox: CODE_SANDBOX, referrerPolicy: REFERRER_POLICY, height: 500 };
  },
  oembed: "https://codesandbox.io/oembed",
  csp: { frame: ["https://codesandbox.io", "https://*.csb.app"], img: ["https://codesandbox.io"] },
  docs: ["https://codesandbox.io/docs/learn/sandboxes/embedding", "https://oembed.com/providers.json"],
};

const STACKBLITZ_ID = /^[A-Za-z0-9_-]{1,100}$/;

export const stackblitz: EmbedProvider = {
  name: "stackblitz",
  label: "StackBlitz",
  hosts: ["stackblitz.com"],
  match(url) {
    const [edit, id] = pathSegments(url);
    return edit === "edit" && id !== undefined && STACKBLITZ_ID.test(id) ? { id, kind: "project", height: 500, url: `https://stackblitz.com/edit/${id}` } : null;
  },
  frame(embed) {
    if (!STACKBLITZ_ID.test(embed.id)) return null;
    return { src: `https://stackblitz.com/edit/${embed.id}?embed=1`, allow: "clipboard-write; cross-origin-isolated", sandbox: CODE_SANDBOX, referrerPolicy: REFERRER_POLICY, height: 500 };
  },
  csp: { frame: ["https://stackblitz.com", "https://*.stackblitz.io", "https://*.webcontainer.io"], img: [] },
  docs: ["https://developer.stackblitz.com/guides/integration/embedding"],
};

const GIST_ID = /^(?:([A-Za-z0-9-]{1,39})\/)?([0-9a-f]{20,40})$/;

export const gist: EmbedProvider = {
  name: "gist",
  label: "GitHub Gist",
  hosts: ["gist.github.com"],
  match(url) {
    const segments = pathSegments(url);
    const id = segments.slice(0, 2).join("/").replace(/\.js$/, "");
    const parts = GIST_ID.exec(id);
    if (parts === null || segments.length > 2) return null;
    return { id, kind: "gist", url: `https://gist.github.com/${id}` };
  },
  // GitHub's only embed is a script; shown as a card unless the widget is turned on.
  widget: {
    scriptSrc: ["https://gist.github.com"],
    frameSrc: [],
    html: (embed) => (GIST_ID.test(embed.id) ? `<script src="https://gist.github.com/${embed.id}.js"></script>` : null),
  },
  csp: { frame: [], img: [] },
  docs: ["https://docs.github.com/en/get-started/writing-on-github/editing-and-sharing-content-with-gists/creating-gists"],
};

const MAPS_KEY = /^[A-Za-z0-9_-]{20,60}$/;
const MAPS_VIEW = /^(-?\d{1,3}(?:\.\d{1,12})?),(-?\d{1,3}(?:\.\d{1,12})?),(\d{1,2}(?:\.\d{1,4})?)$/;
const MAPS_PB = /^![A-Za-z0-9!._*%:-]{1,3000}$/;

export const googleMaps: EmbedProvider = {
  name: "google-maps",
  label: "Google Maps",
  hosts: ["google.com"],
  match(url) {
    const host = url.hostname;
    const segments = pathSegments(url);
    const isMaps = host === "maps.google.com" ? true : (host === "www.google.com" || host === "google.com") && segments[0] === "maps";
    if (!isMaps) return null;
    const rest = host === "maps.google.com" && segments[0] !== "maps" ? segments : segments.slice(1);
    if (rest[0] === "embed") {
      const pb = url.searchParams.get("pb");
      return pb !== null && MAPS_PB.test(pb) ? { id: pb, kind: "embed", aspect: 4 / 3 } : null;
    }
    const at = rest.find((segment) => segment.startsWith("@"));
    const view = at === undefined ? null : /^@(-?[\d.]+),(-?[\d.]+),([\d.]+)z/.exec(at);
    if (rest[0] === "place" && rest[1] !== undefined) {
      const place = capLength(rest[1].replace(/\+/g, " ").trim(), 200);
      return place === "" ? null : { id: place, kind: "place", aspect: 4 / 3 };
    }
    if (view !== null) {
      const id = `${view[1]},${view[2]},${view[3]}`;
      return MAPS_VIEW.test(id) ? { id, kind: "view", aspect: 4 / 3 } : null;
    }
    const q = url.searchParams.get("q")?.trim();
    const query = q === undefined ? undefined : capLength(q, 200);
    return query ? { id: query, kind: "place", aspect: 4 / 3 } : null;
  },
  frame(embed, context) {
    const frame = (src: string) => ({ src, allow: "fullscreen", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY, aspect: 4 / 3 });
    // "Share > Embed a map" URLs need no key.
    if (embed.kind === "embed") return MAPS_PB.test(embed.id) ? frame(`https://www.google.com/maps/embed?pb=${encodeURIComponent(embed.id)}`) : null;
    const key = context.googleMapsKey;
    if (key === undefined || !MAPS_KEY.test(key)) return null;
    if (embed.kind === "view") {
      const parts = MAPS_VIEW.exec(embed.id);
      return parts === null ? null : frame(`https://www.google.com/maps/embed/v1/view?key=${key}&center=${parts[1]},${parts[2]}&zoom=${Math.round(Number(parts[3]))}`);
    }
    if (embed.kind === "place" && embed.id !== "" && embed.id.length <= 200) return frame(`https://www.google.com/maps/embed/v1/place?key=${key}&q=${encodeURIComponent(embed.id)}`);
    return null;
  },
  csp: { frame: ["https://www.google.com"], img: [] },
  docs: ["https://developers.google.com/maps/documentation/embed/embedding-map"],
};

const DOCS_ID = /^(document|spreadsheets|presentation)\/(e\/)?([A-Za-z0-9_-]{20,200})$/;

export const googleDocs: EmbedProvider = {
  name: "google-docs",
  label: "Google Docs",
  hosts: ["docs.google.com"],
  match(url) {
    const [type, d, first, second] = pathSegments(url);
    if (d !== "d" || first === undefined) return null;
    const id = first === "e" ? `${type}/e/${second}` : `${type}/${first}`;
    const parts = DOCS_ID.exec(id);
    if (parts === null) return null;
    // Only "Publish to the web" links (/d/e/…) can be shown in a frame; others become a card.
    return { id, kind: parts[1]!, ...(parts[1] === "presentation" ? { aspect: 16 / 9 } : { height: 600 }) };
  },
  frame(embed) {
    const parts = DOCS_ID.exec(embed.id);
    if (parts === null || parts[2] === undefined) return null;
    const base = `https://docs.google.com/${parts[1]}/d/e/${parts[3]}`;
    const common = { allow: "fullscreen", sandbox: PLAYER_SANDBOX, referrerPolicy: REFERRER_POLICY };
    if (parts[1] === "document") return { ...common, src: `${base}/pub?embedded=true`, height: 600 };
    if (parts[1] === "spreadsheets") return { ...common, src: `${base}/pubhtml?widget=true&headers=false`, height: 600 };
    return { ...common, src: `${base}/embed?start=false&loop=false`, aspect: 16 / 9 };
  },
  csp: { frame: ["https://docs.google.com"], img: [] },
  docs: ["https://support.google.com/docs/answer/183965"],
};

const MIRO_ID = /^[A-Za-z0-9_=-]{6,40}$/;

export const miro: EmbedProvider = {
  name: "miro",
  label: "Miro",
  hosts: ["miro.com"],
  match(url) {
    const [app, kind, id] = pathSegments(url);
    return app === "app" && (kind === "board" || kind === "live-embed") && id !== undefined && MIRO_ID.test(id) ? { id, kind: "board", aspect: 16 / 9, url: `https://miro.com/app/board/${id}/` } : null;
  },
  frame(embed) {
    if (!MIRO_ID.test(embed.id)) return null;
    // autoplay=true skips Miro's preloader; the user already clicked.
    return { src: `https://miro.com/app/live-embed/${embed.id}/?autoplay=true`, allow: "fullscreen; clipboard-write", sandbox: APP_SANDBOX, referrerPolicy: REFERRER_POLICY, aspect: 16 / 9 };
  },
  oembed: "https://miro.com/api/v1/oembed",
  csp: { frame: ["https://miro.com"], img: [] },
  docs: ["https://developers.miro.com/docs/miro-live-embed-with-a-direct-link", "https://developers.miro.com/docs/oembed-live-embed"],
};

export const excalidraw: EmbedProvider = {
  name: "excalidraw",
  label: "Excalidraw",
  hosts: ["excalidraw.com"],
  match(url) {
    // Shareable links keep the scene id and its key in the fragment; only the id is stored as `id`.
    const shared = /^#(json|room)=([A-Za-z0-9_-]{5,80}),/.exec(url.hash);
    return shared === null ? null : { id: `${shared[1]}:${shared[2]}`, kind: shared[1] === "room" ? "room" : "scene" };
  },
  csp: { frame: [], img: [] },
  docs: ["https://github.com/excalidraw/excalidraw#readme"],
};

const CALENDLY_ID = /^[A-Za-z0-9_-]{1,100}(\/[A-Za-z0-9_-]{1,100})?$/;
const CALENDLY_RESERVED = new Set(["app", "login", "signup", "pages", "integrations", "pricing", "blog", "resources", "help", "event_types", "legal", "about"]);

export const calendly: EmbedProvider = {
  name: "calendly",
  label: "Calendly",
  hosts: ["calendly.com"],
  match(url) {
    if (url.hostname !== "calendly.com" && url.hostname !== "www.calendly.com") return null;
    const segments = pathSegments(url);
    const id = segments.slice(0, 2).join("/");
    if (segments.length === 0 || segments.length > 2 || CALENDLY_RESERVED.has(segments[0]!) || !CALENDLY_ID.test(id)) return null;
    return { id, kind: "scheduling", height: 700, url: `https://calendly.com/${id}` };
  },
  frame(embed, context) {
    if (!CALENDLY_ID.test(embed.id)) return null;
    const host = context.host?.toLowerCase();
    const params = host !== undefined && isHostname(host) ? `?embed_domain=${host}&embed_type=Inline` : "";
    return { src: `https://calendly.com/${embed.id}${params}`, allow: "fullscreen", sandbox: APP_SANDBOX, referrerPolicy: REFERRER_POLICY, height: 700 };
  },
  csp: { frame: ["https://calendly.com"], img: [] },
  docs: ["https://calendly.com/help/how-to-embed-calendly-with-an-iframe", "https://calendly.com/help/advanced-calendly-embed-for-developers"],
};

const TYPEFORM_ID = /^[A-Za-z0-9]{4,20}$/;

export const typeform: EmbedProvider = {
  name: "typeform",
  label: "Typeform",
  hosts: ["typeform.com"],
  match(url) {
    const [to, id] = pathSegments(url);
    return to === "to" && id !== undefined && TYPEFORM_ID.test(id) ? { id, kind: "form", height: 500, url: `https://form.typeform.com/to/${id}` } : null;
  },
  frame(embed) {
    if (!TYPEFORM_ID.test(embed.id)) return null;
    // disable-auto-focus keeps the form from taking focus while the page loads.
    return { src: `https://form.typeform.com/to/${embed.id}?disable-auto-focus=true`, allow: "fullscreen", sandbox: APP_SANDBOX, referrerPolicy: REFERRER_POLICY, height: 500 };
  },
  csp: { frame: ["https://form.typeform.com"], img: [] },
  docs: ["https://help.typeform.com/hc/en-us/articles/4404417003156-Troubleshooting-embedded-forms", "https://www.typeform.com/developers/embed/custom-embed/"],
};
