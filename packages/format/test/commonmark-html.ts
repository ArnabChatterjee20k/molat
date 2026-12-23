// Renders the Markdown parser's syntax tree as HTML the way the CommonMark and GFM spec examples
// write it, so the parser can be checked against them. Test code only.
import type { FlowNode, PhrasingNode, RootNode } from "../src/markdown/syntax.ts";

const escapeHtml = (text: string): string => text.replace(/[&<>"]/g, (char) => (char === "&" ? "&amp;" : char === "<" ? "&lt;" : char === ">" ? "&gt;" : "&quot;"));

const urlSafe = /[A-Za-z0-9;/?:@&=+$,\-_.!~*'()#]/;

/** A URL with what may not appear in one percent-encoded, as the spec examples show hrefs. */
function encodeUrl(url: string): string {
  let out = "";
  for (let i = 0; i < url.length; i++) {
    const char = url[i]!;
    if (char === "%" && /^[0-9a-fA-F]{2}$/.test(url.slice(i + 1, i + 3))) out += char;
    else if (urlSafe.test(char)) out += char;
    else {
      const code = url.codePointAt(i)!;
      const whole = String.fromCodePoint(code);
      if (code > 0xffff) i++;
      out += code >= 0xd800 && code <= 0xdfff ? "%EF%BF%BD" : encodeURIComponent(whole).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    }
  }
  return out;
}

function altText(nodes: readonly PhrasingNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") out += escapeHtml(node.value);
    else if (node.type === "inlineCode") out += escapeHtml(node.value);
    else if (node.type === "inlineMath") out += escapeHtml(`$${node.value}$`);
    else if (node.type === "html") out += node.value;
    else if (node.type === "break") out += "\n";
    else if (node.type === "image") out += altText(node.description);
    else if ("children" in node) out += altText(node.children);
  }
  return out;
}

function inlines(nodes: readonly PhrasingNode[]): string {
  let out = "";
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        out += escapeHtml(node.value);
        break;
      case "inlineMath":
        out += `<span class="math">${escapeHtml(node.value)}</span>`;
        break;
      case "inlineCode":
        out += `<code>${escapeHtml(node.value)}</code>`;
        break;
      case "emphasis":
        out += `<em>${inlines(node.children)}</em>`;
        break;
      case "strong":
        out += `<strong>${inlines(node.children)}</strong>`;
        break;
      case "delete":
        out += `<del>${inlines(node.children)}</del>`;
        break;
      case "break":
        out += "<br />\n";
        break;
      case "link":
        out += `<a href="${escapeHtml(encodeUrl(node.url))}"${node.title !== null ? ` title="${escapeHtml(node.title)}"` : ""}>${inlines(node.children)}</a>`;
        break;
      case "image":
        out += `<img src="${escapeHtml(encodeUrl(node.url))}" alt="${altText(node.description)}"${node.title !== null ? ` title="${escapeHtml(node.title)}"` : ""} />`;
        break;
      case "html":
        out += node.value;
        break;
    }
  }
  return out;
}

class Writer {
  out = "";

  /** Starts a new line unless the output already ends one. */
  cr(): void {
    if (this.out.length && !this.out.endsWith("\n")) this.out += "\n";
  }

  blocks(nodes: readonly FlowNode[], isTight: boolean): void {
    for (const node of nodes) this.block(node, isTight);
  }

  block(node: FlowNode, isTight: boolean): void {
    switch (node.type) {
      case "paragraph":
        if (isTight) this.out += inlines(node.children);
        else {
          this.cr();
          this.out += `<p>${inlines(node.children)}</p>`;
          this.cr();
        }
        return;
      case "heading":
        this.cr();
        this.out += `<h${node.depth}>${inlines(node.children)}</h${node.depth}>`;
        this.cr();
        return;
      case "thematicBreak":
        this.cr();
        this.out += "<hr />";
        this.cr();
        return;
      case "blockquote":
        this.cr();
        this.out += "<blockquote>";
        this.cr();
        this.blocks(node.children, false);
        this.cr();
        this.out += "</blockquote>";
        this.cr();
        return;
      case "code": {
        this.cr();
        const language = node.info.split(/[ \t]/)[0];
        this.out += `<pre><code${language ? ` class="language-${escapeHtml(language)}"` : ""}>${escapeHtml(node.value)}</code></pre>`;
        this.cr();
        return;
      }
      case "html":
        this.cr();
        this.out += node.value;
        this.cr();
        return;
      case "list": {
        const tag = node.ordered ? "ol" : "ul";
        this.cr();
        this.out += node.ordered && node.start !== 1 ? `<ol start="${node.start}">` : `<${tag}>`;
        this.cr();
        for (const item of node.children) {
          this.out += "<li>";
          if (item.checked !== null) this.out += item.checked ? '<input checked="" disabled="" type="checkbox"> ' : '<input disabled="" type="checkbox"> ';
          this.blocks(item.children, node.isTight);
          this.out += "</li>";
          this.cr();
        }
        this.out += `</${tag}>`;
        this.cr();
        return;
      }
      case "table": {
        this.cr();
        const cell = (tag: string, c: number, children: readonly PhrasingNode[]): string => {
          const align = node.align[c];
          return `<${tag}${align ? ` align="${align}"` : ""}>${inlines(children)}</${tag}>\n`;
        };
        const [header, ...body] = node.children;
        this.out += "<table>\n<thead>\n<tr>\n";
        header!.children.forEach((c, i) => (this.out += cell("th", i, c.children)));
        this.out += "</tr>\n</thead>\n";
        if (body.length) {
          this.out += "<tbody>\n";
          for (const row of body) {
            this.out += "<tr>\n";
            node.align.forEach((_, i) => (this.out += cell("td", i, row.children[i]?.children ?? [])));
            this.out += "</tr>\n";
          }
          this.out += "</tbody>\n";
        }
        this.out += "</table>";
        this.cr();
        return;
      }
      case "definition":
        return;
    }
  }
}

/** The tree as HTML. */
export function renderHtml(root: RootNode): string {
  const writer = new Writer();
  writer.blocks(root.children, false);
  return writer.out;
}
