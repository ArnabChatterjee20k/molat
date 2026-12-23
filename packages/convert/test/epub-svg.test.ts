// SVG pictures in a book: written out again, so always well formed, and never with code or anything loaded (#995).
import { describe, expect, it } from "vitest";
import { bookSvg } from "../src/epub/svg.ts";

const kept = (source: string): string | null => {
  const bytes = bookSvg(new TextEncoder().encode(source));
  return bytes && new TextDecoder().decode(bytes);
};
const open = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"';
const inSvg = (inner: string, attrs = "") => `<svg xmlns="http://www.w3.org/2000/svg"${attrs}>${inner}</svg>`;

describe("bookSvg", () => {
  it.each([
    ["xlink:href without its namespace", inSvg('<use xlink:href="#a"/>'), `${open}><use xlink:href="#a"/></svg>`],
    ["xlink under another prefix", inSvg('<use x:href="#a"/>', ' xmlns:x="http://www.w3.org/1999/xlink"'), `${open}><use xlink:href="#a"/></svg>`],
    ["no SVG namespace, or only in a comment", '<!-- http://www.w3.org/2000/svg --><svg><g/></svg>', `${open}><g/></svg>`],
    ["the SVG namespace under a prefix", '<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:g/></s:svg>', `${open}><g/></svg>`],
    ["&nbsp; from a web page", inSvg("<text>a&nbsp;b</text>"), `${open}><text>a\u00a0b</text></svg>`],
    ["a bare &", inSvg("<text>R&D &amp; more</text>"), `${open}><text>R&amp;D &amp; more</text></svg>`],
    ["a repeated attribute", inSvg('<g id="a" id="b"/>'), `${open}><g id="b"/></svg>`],
    ["< in an attribute", inSvg('<g id="a<b"/>'), `${open}><g id="a&lt;b"/></svg>`],
    ["a control character", inSvg("<text>a\u0001b</text>"), `${open}><text>ab</text></svg>`],
    ["text after the picture", `${inSvg("<g/>")} more`, `${open}><g/></svg>`],
    ["another encoding named", `<?xml version="1.0" encoding="ISO-8859-1"?>${inSvg("<g/>")}`, `${open}><g/></svg>`],
    ["a DOCTYPE", `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">${inSvg("<g/>")}`, `${open}><g/></svg>`],
    ["a drawing program's own elements", inSvg('<metadata><x/></metadata><i:view xmlns:i="urn:i" zoom="1"/><g i:label="Layer" xmlns:i="urn:i" id="a"/>'), `${open}><g id="a"/></svg>`],
    ["text that only looks like CSS in an id", inSvg('<g id="image(1)" class="a\\b" data-from="C:\\url(x)"/>'), `${open}><g id="image(1)" class="a\\b" data-from="C:\\url(x)"/></svg>`],
    ["named characters in a comment or CDATA", `<!-- &copy; 2020 -->${inSvg("<!-- &company; --><text><![CDATA[&copy;]]></text>")}`, `${open}><text>&amp;copy;</text></svg>`],
    ["text that flows in a shape, and an SVG font", inSvg('<flowRoot><flowRegion><rect/></flowRegion><flowPara>a</flowPara></flowRoot><font><font-face><font-face-src><font-face-uri xlink:href="https://example.com/x.svg"/></font-face-src></font-face><glyph d="M0 0"/></font><g/>'), `${open}><g/></svg>`],
    ["an HTML video, which no reader shows there", inSvg('<video xmlns="http://www.w3.org/1999/xhtml" poster="https://example.com/x.png"/><g/>'), `${open}><g/></svg>`],
    ["links", inSvg('<a href="https://example.com/"><g/></a>'), `${open}><a><g/></a></svg>`],
  ])("keeps a picture with %s, well formed", (_name, source, expected) => {
    expect(kept(source)).toBe(expected);
  });

  it("changes nothing in what an ordinary picture draws", () => {
    const inner = '<title>T</title><defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs><style>.a &gt; .b{fill:url(#g)} /* &amp; */</style><g class="a" style="fill: url(\'#g\'); opacity: .5" xml:space="preserve"> <path d="M0 0L1 1"/> <image href="data:image/png;base64,AA=="/></g><circle r="1"><animate attributeName="r" values="1;2" dur="1s"/></circle>';
    expect(kept(`${open} viewBox="0 0 1 1">${inner}</svg>`)).toBe(`${open} viewBox="0 0 1 1">${inner}</svg>`);
  });

  it("keeps a drawing Inkscape saved on Windows, without the paths it notes down", () => {
    const source = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!-- Created with Inkscape (http://www.inkscape.org/) -->
<svg xmlns="http://www.w3.org/2000/svg" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="9" height="9" sodipodi:docbase="C:\\Users\\Ana" sodipodi:docname="logo.svg"><sodipodi:namedview id="base" inkscape:zoom="1"/><g id="layer1" inkscape:groupmode="layer" inkscape:export-filename="C:\\Users\\Ana\\logo.png" inkscape:export-xdpi="90"><rect width="9" height="9" style="fill:#f00;stroke:none"/></g></svg>`;
    expect(kept(source)).toBe(`${open} width="9" height="9"><g id="layer1"><rect width="9" height="9" style="fill:#f00;stroke:none"/></g></svg>`);
  });

  it.each([
    ["a script", "<script>1</script>"],
    ["an event handler", '<g onload="x()"/>'],
    ["HTML", "<foreignObject><p/></foreignObject>"],
    ["an image from the web", '<image href="https://example.com/x.png"/>'],
    ["an SVG inside", '<image href="data:image/svg+xml,x"/>'],
    ["an address of its own to start from", '<g xml:base="https://example.com/"><use href="#a"/></g>'],
    ["an address set later", '<image href="#a"><set attributeName="href" to="https://example.com/x.png"/></image>'],
    ["an address animated by its older name", '<image href="#a"><animate attributeName="xlink:href" values="https://example.com/x.png"/></image>'],
    ["@import", "<style>@import 'https://example.com/x.css';</style>"],
    ["an escaped @import", "<style>@\\69mport 'https://example.com/x.css';</style>"],
    ["@import split by CDATA", "<style>@im<![CDATA[port 'https://example.com/x.css';]]></style>"],
    ["@import split by a comment", "<style>@im/**/port 'https://example.com/x.css';</style>"],
    ["an escaped url()", '<g style="fill:\\75rl(https://example.com/x.svg#a)"/>'],
    ["url() with a space inside its quotes", "<g fill=\"url(' https://example.com/x.svg#a')\"/>"],
    ["url() between strings that look like a comment", '<style>a{b:"/*";fill:url(https://example.com/x.svg#a);c:"*/"}</style>'],
    ["image-set()", '<style>g{background:image-set("https://example.com/x.png" 1x)}</style>'],
    ["url() in what an animation sets", '<rect><set attributeName="fill" to="url(https://example.com/x.svg#a)"/></rect>'],
    ["url() in every attribute that takes one", '<path marker-end="url(https://example.com/x.svg#a)"/>'],
    ["@import split by a character XML can't hold", "<style>@im\u0001port 'https://example.com/x.css';</style>"],
    ["url() split by such a character", '<g fill="ur&#1;l(https://example.com/x.svg#a)"/>'],
    ["an animated address split by such a character", '<image href="#a"><set attributeName="hr&#1;ef" to="https://example.com/x.png"/></image>'],
    ["a character name only its own file defines", "<text>&company;</text>"],
    ["an element left open", "<g>"],
  ])("doesn't keep a picture with %s", (_name, inner) => {
    expect(kept(inSvg(inner))).toBeNull();
  });

  it("keeps only SVG in UTF-8, without a style sheet beside it", () => {
    expect(kept("<html/>")).toBeNull();
    expect(kept("")).toBeNull();
    expect(kept(`<?xml-stylesheet href="x.css"?>${inSvg("<g/>")}`)).toBeNull();
    expect(bookSvg(Uint8Array.of(...new TextEncoder().encode("<svg><text>"), 0xe9))).toBeNull();
    expect(kept(inSvg(`${"<g>".repeat(300)}${"</g>".repeat(300)}`))).toBeNull();
  });
});
