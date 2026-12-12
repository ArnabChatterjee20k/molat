const SAFE_SCHEMES = new Set(["http", "https", "mailto", "tel"]);

/**
 * Whether a link target is safe to render as a live link: http, https, mailto, tel, or a relative
 * URL. Browsers ignore ASCII whitespace and control characters in a scheme ("java\tscript:"), so
 * those are removed before the check. DOM-free, so other packages can reuse it.
 */
export function isSafeHref(href: string): boolean {
  const compact = href.replace(/[\u0000-\u0020\u007f]/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1];
  return scheme === undefined || SAFE_SCHEMES.has(scheme.toLowerCase());
}
