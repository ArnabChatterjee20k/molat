// Reading a skill from a web address or a GitHub page, in the browser. The address is untrusted: https only, no
// credentials, no redirects, a deadline, a size cap enforced while the body is read, and text only. GitHub pages are
// read through raw.githubusercontent.com, never through an address the person typed. The text then goes through
// `parseSkill` and the same preview as a file. No DOM.
import { fail, ok } from "@molat/engine";
import type { Result } from "@molat/engine";
import { skillLimits } from "./skill.ts";

export const skillFetchLimits = {
  /** Characters of an address that are looked at. */
  maxAddressChars: 2048,
  /** Milliseconds the host has to send the whole file. */
  timeoutMs: 10_000,
} as const;

const downloadAdvice = "Download the file and use “Choose a .md file…” instead.";
const segment = /^[A-Za-z0-9._~%+=@-]{1,200}$/;
const ownerOrRepo = /^[A-Za-z0-9._-]{1,100}$/;
const fileName = /\.(?:md|markdown|txt)$/i;

function isNameOfHost(host: string): boolean {
  // A real name with a dot: no IP addresses (either kind), no single-label names such as `localhost`.
  return host.includes(".") && !host.includes(":") && !/^[\d.]+$/.test(host) && !host.endsWith(".");
}

function safeSegments(parts: readonly string[]): boolean {
  return parts.length > 0 && parts.every((part) => part !== "." && part !== ".." && segment.test(part));
}

/** The file a GitHub page names, as a raw.githubusercontent.com address. Null when the path is not a repository, a blob or a tree. */
function rawGitHubAddress(path: string): string | null {
  const parts = path.split("/").filter((part) => part !== "");
  const [owner, repo, kind, ...rest] = parts;
  if (owner === undefined || repo === undefined || !ownerOrRepo.test(owner) || !ownerOrRepo.test(repo)) return null;
  const base = `https://raw.githubusercontent.com/${owner}/${repo}`;
  if (kind === undefined) return `${base}/HEAD/SKILL.md`;
  if (kind === "blob") return safeSegments(rest) && rest.length >= 2 && fileName.test(rest.at(-1)!) ? `${base}/${rest.join("/")}` : null;
  if (kind === "tree") return safeSegments(rest) ? `${base}/${rest.join("/")}/SKILL.md` : null;
  return null;
}

/** The address to read: the person's https address as given, or the raw address behind a github.com repository, blob or tree page. */
export function skillAddress(input: string): Result<URL> {
  const typed = input.trim();
  if (typed === "") return fail("empty_address", "Type a web address first.", "Paste an https address, or a github.com repository or file page.");
  if (typed.length > skillFetchLimits.maxAddressChars) return fail("address_too_long", `A web address can be at most ${skillFetchLimits.maxAddressChars} characters.`, "Paste a shorter address.");
  let url: URL;
  try {
    url = new URL(typed);
  } catch {
    return fail("invalid_address", "That is not a web address.", "Paste an address that starts with https://.");
  }
  if (url.protocol !== "https:") return fail("not_https", "Only https addresses can be read.", "Use an address that starts with https://.");
  if (url.username !== "" || url.password !== "") return fail("address_has_credentials", "An address with a name or password in it is refused.", "Remove the name and password from the address.");
  if (url.port !== "") return fail("address_has_port", "Only the standard https port is allowed.", "Remove the port from the address.");
  if (!isNameOfHost(url.hostname)) return fail("invalid_host", "Only addresses with a website name can be read, not numbers or local names.", downloadAdvice);
  url.hash = "";
  if (url.hostname === "github.com" || url.hostname === "www.github.com") {
    const raw = rawGitHubAddress(url.pathname);
    if (raw === null) return fail("unsupported_github_address", "Use github.com/<owner>/<repo>, or a link to a .md file in a repository.", "Open the file on GitHub and copy its address.");
    return ok(new URL(raw));
  }
  return ok(url);
}

async function readCapped(body: ReadableStream<Uint8Array> | null, maxChars: number, signal: AbortSignal): Promise<Result<string>> {
  if (body === null) return fail("empty_response", "The address sent nothing.", downloadAdvice);
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  // UTF-8 has at most 3 bytes for each UTF-16 unit, so this many bytes can never be a file within the cap.
  const maxBytes = maxChars * 3 + 4;
  // A body that stalls ends with the deadline even when its stream ignores the signal.
  const aborted = new Promise<never>((_, reject) => {
    const stop = () => reject(new Error("aborted"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  aborted.catch(() => undefined);
  let bytes = 0;
  let text = "";
  const tooLarge = () => {
    void reader.cancel().catch(() => undefined);
    return fail("too_large", `A skill can be at most ${maxChars} characters; that file is longer.`, "Choose a shorter skill.");
  };
  const invalid = () => fail("invalid_text", "The file is not valid UTF-8 text.", "Choose a plain Markdown file.");
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) return tooLarge();
      try {
        text += decoder.decode(value, { stream: true });
      } catch {
        void reader.cancel().catch(() => undefined);
        return invalid();
      }
      if (text.length > maxChars) return tooLarge();
    }
    try {
      text += decoder.decode();
    } catch {
      return invalid();
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  }
  return text.length > maxChars ? tooLarge() : ok(text);
}

export interface SkillFetchOptions {
  /** The fetch to use; the page's own by default. Tests pass a stand-in. */
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxChars?: number;
}

/**
 * Reads the text a skill address points to. Every refusal is a result with a message the person can act on;
 * the text is not yet checked as a skill (that is `parseSkill`'s job).
 */
export async function fetchSkillText(input: string, options: SkillFetchOptions = {}): Promise<Result<{ readonly text: string; readonly address: string }>> {
  const address = skillAddress(input);
  if (!address.ok) return address;
  const url = address.value;
  const maxChars = options.maxChars ?? skillLimits.maxChars;
  const timeoutMs = options.timeoutMs ?? skillFetchLimits.timeoutMs;
  const abort = new AbortController();
  let isTimedOut = false;
  const timer = setTimeout(() => {
    isTimedOut = true;
    abort.abort();
  }, timeoutMs);
  try {
    let response: Response;
    try {
      response = await (options.fetch ?? fetch)(url.href, { method: "GET", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store", mode: "cors", signal: abort.signal });
    } catch {
      if (isTimedOut) return fail("timed_out", `${url.hostname} did not answer within ${Math.round(timeoutMs / 1000)} seconds.`, downloadAdvice);
      return fail("fetch_blocked", `${url.hostname} could not be read from this page. Many sites do not let other pages read their files, and the address may redirect or be offline.`, downloadAdvice);
    }
    if (!response.ok) return fail("bad_status", `${url.hostname} answered ${response.status}.`, "Check the address, and that the file is public.");
    const type = response.headers.get("content-type");
    if (type !== null && type.trim() !== "" && !/^text\//i.test(type.trim())) return fail("not_text", "The address does not point to a text file.", "Use a link to a Markdown file, such as a raw file.");
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > maxChars * 3 + 4) return fail("too_large", `A skill can be at most ${maxChars} characters; that file is longer.`, "Choose a shorter skill.");
    let read: Result<string>;
    try {
      read = await readCapped(response.body, maxChars, abort.signal);
    } catch {
      return isTimedOut ? fail("timed_out", `${url.hostname} did not finish sending within ${Math.round(timeoutMs / 1000)} seconds.`, downloadAdvice) : fail("read_failed", "The file could not be read to the end.", downloadAdvice);
    }
    return read.ok ? ok({ text: read.value, address: url.href }) : read;
  } finally {
    clearTimeout(timer);
  }
}
