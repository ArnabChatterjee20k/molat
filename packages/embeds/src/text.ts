// Cleaning for every string that comes from a URL, a provider or a stored block.

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g;

/** Plain text, safe to show: control and bidi-override characters removed, whitespace collapsed, at most `max` characters. */
export function cleanText(value: unknown, max = 300): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(CONTROL, "").replace(/\s+/g, " ").trim();
  if (text === "") return undefined;
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

/** An absolute http(s) URL without credentials, or undefined. Relative values resolve against `base`. */
export function cleanUrl(value: unknown, base?: string | URL): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(value.trim(), base);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  return url.href;
}

/** A positive finite number, or undefined. */
export function cleanNumber(value: unknown, max = 100_000): number | undefined {
  const number = typeof value === "string" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number <= 0 || number > max) return undefined;
  return number;
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…" };

/** Decodes the HTML character references found in attribute values and text. */
export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (whole, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    }
    return ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/** Text content of an HTML fragment: tags dropped, entities decoded, cleaned. */
export function textOfHtml(html: string, max = 600): string | undefined {
  const withBreaks = html.replace(/<br\s*\/?>/gi, " ").replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ");
  return cleanText(decodeEntities(withBreaks.replace(/<[^>]*>/g, " ")), max);
}
