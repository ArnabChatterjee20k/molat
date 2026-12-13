import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { parseSkill, skillLimits } from "../src/skill.ts";
import { fetchSkillText, skillAddress, skillFetchLimits } from "../src/skill-source.ts";

const addressOf = (input: string): string => {
  const result = skillAddress(input);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value.href;
};
const codeOf = (input: string): string => {
  const result = skillAddress(input);
  if (result.ok) throw new Error(`accepted ${result.value.href}`);
  return result.error.code;
};

const skillText = "---\nname: Remote voice\ndescription: Fetched.\n---\nBe warm.\n";

/** A fetch stand-in that answers every request with `make()` and records how it was called. */
function fetchWith(make: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const stand: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return make();
  };
  return { fetch: stand, calls };
}

function streamOf(chunks: Uint8Array[], onPull?: () => void): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull?.();
      if (at < chunks.length) controller.enqueue(chunks[at++]!);
      else controller.close();
    },
  });
}
const bytes = (text: string) => new TextEncoder().encode(text);

describe("skill addresses", () => {
  test("a GitHub repository, blob or tree page is read through raw.githubusercontent.com", () => {
    expect(addressOf("https://github.com/acme/voice")).toBe("https://raw.githubusercontent.com/acme/voice/HEAD/SKILL.md");
    expect(addressOf("https://github.com/acme/voice/")).toBe("https://raw.githubusercontent.com/acme/voice/HEAD/SKILL.md");
    expect(addressOf("https://github.com/acme/voice/blob/main/skills/plain/SKILL.md?plain=1#L3")).toBe("https://raw.githubusercontent.com/acme/voice/main/skills/plain/SKILL.md");
    expect(addressOf("https://github.com/acme/voice/tree/main/skills/plain")).toBe("https://raw.githubusercontent.com/acme/voice/main/skills/plain/SKILL.md");
    expect(addressOf("https://www.github.com/acme/voice")).toBe("https://raw.githubusercontent.com/acme/voice/HEAD/SKILL.md");
  });

  test("another https address is read as given, without its fragment", () => {
    expect(addressOf("  https://example.com/styles/voice.md#top ")).toBe("https://example.com/styles/voice.md");
    expect(addressOf("https://raw.githubusercontent.com/acme/voice/main/SKILL.md")).toBe("https://raw.githubusercontent.com/acme/voice/main/SKILL.md");
  });

  test("addresses that are not plain https to a named host are refused", () => {
    expect(codeOf("")).toBe("empty_address");
    expect(codeOf("not a url")).toBe("invalid_address");
    expect(codeOf("http://example.com/voice.md")).toBe("not_https");
    expect(codeOf("ftp://example.com/voice.md")).toBe("not_https");
    expect(codeOf("javascript:alert(1)")).toBe("not_https");
    expect(codeOf("data:text/plain,hello")).toBe("not_https");
    expect(codeOf("file:///etc/passwd")).toBe("not_https");
    expect(codeOf("https://user:secret@example.com/voice.md")).toBe("address_has_credentials");
    expect(codeOf("https://user@example.com/voice.md")).toBe("address_has_credentials");
    expect(codeOf("https://example.com:8443/voice.md")).toBe("address_has_port");
    expect(codeOf("https://127.0.0.1/voice.md")).toBe("invalid_host");
    expect(codeOf("https://2130706433/voice.md")).toBe("invalid_host");
    expect(codeOf("https://[::1]/voice.md")).toBe("invalid_host");
    expect(codeOf("https://localhost/voice.md")).toBe("invalid_host");
    expect(codeOf("https://intranet/voice.md")).toBe("invalid_host");
  });

  test("a GitHub address that does not name a repository file is refused, and nothing builds an address on another host", () => {
    expect(codeOf("https://github.com/")).toBe("unsupported_github_address");
    expect(codeOf("https://github.com/acme")).toBe("unsupported_github_address");
    expect(codeOf("https://github.com/acme/voice/issues/3")).toBe("unsupported_github_address");
    expect(codeOf("https://github.com/acme/voice/blob/main/logo.png")).toBe("unsupported_github_address");
    expect(codeOf("https://github.com/acme/voice/blob/main/../secret.md")).toBe("unsupported_github_address");
    expect(codeOf("https://github.com/acme@evil.example/voice")).toBe("unsupported_github_address");
    expect(addressOf("https://github.com/acme/voice/blob/main//x.md")).toBe("https://raw.githubusercontent.com/acme/voice/main/x.md");
    expect(addressOf("https://github.com.evil.example/acme/voice")).toBe("https://github.com.evil.example/acme/voice");
  });

  test("a very long address is refused before it is parsed", () => {
    expect(codeOf(`https://example.com/${"a".repeat(skillFetchLimits.maxAddressChars)}`)).toBe("address_too_long");
  });
});

describe("fetching a skill", () => {
  test("a text file is read with no credentials, no redirects and no custom headers, and parses as a skill", async () => {
    const { fetch, calls } = fetchWith(() => new Response(skillText, { headers: { "content-type": "text/plain; charset=utf-8" } }));
    const result = await fetchSkillText("https://github.com/acme/voice", { fetch });
    expect(result.ok && result.value).toEqual({ text: skillText, address: "https://raw.githubusercontent.com/acme/voice/HEAD/SKILL.md" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://raw.githubusercontent.com/acme/voice/HEAD/SKILL.md");
    expect(calls[0]!.init).toMatchObject({ method: "GET", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", mode: "cors" });
    expect(calls[0]!.init?.headers).toBeUndefined();
    expect(parseSkill(result.ok ? result.value.text : "").ok).toBe(true);
  });

  test("a response with no content type is accepted", async () => {
    const { fetch } = fetchWith(() => new Response(skillText));
    expect((await fetchSkillText("https://example.com/voice.md", { fetch })).ok).toBe(true);
  });

  test("a refused address never reaches the network", async () => {
    const { fetch, calls } = fetchWith(() => new Response(skillText));
    const result = await fetchSkillText("http://example.com/voice.md", { fetch });
    expect(!result.ok && result.error.code).toBe("not_https");
    expect(calls).toHaveLength(0);
  });

  test("a host that blocks cross-origin reads, or redirects, fails with a message that suggests a download", async () => {
    const { fetch } = fetchWith(() => {
      throw new TypeError("Failed to fetch");
    });
    const result = await fetchSkillText("https://example.com/voice.md", { fetch });
    expect(!result.ok && result.error.code).toBe("fetch_blocked");
    expect(!result.ok && result.error.message).toContain("do not let other pages read");
    expect(!result.ok && result.error.fix).toContain("Choose a .md file");
  });

  test("an error status, a type that is not text and an empty body are refused", async () => {
    const status = await fetchSkillText("https://example.com/a.md", { fetch: fetchWith(() => new Response("gone", { status: 404 })).fetch });
    expect(!status.ok && status.error.code).toBe("bad_status");
    for (const type of ["application/json", "image/png", "application/octet-stream"]) {
      const result = await fetchSkillText("https://example.com/a.md", { fetch: fetchWith(() => new Response(skillText, { headers: { "content-type": type } })).fetch });
      expect(!result.ok && result.error.code).toBe("not_text");
    }
    const empty = await fetchSkillText("https://example.com/a.md", { fetch: fetchWith(() => new Response(null)).fetch });
    expect(!empty.ok && empty.error.code).toBe("empty_response");
  });

  test("a body over the cap is refused, and reading stops at the cap instead of draining the rest", async () => {
    let pulled = 0;
    const chunk = bytes("x".repeat(1024));
    const chunks = Array.from({ length: 4096 }, () => chunk);
    const { fetch } = fetchWith(() => new Response(streamOf(chunks, () => pulled++), { headers: { "content-type": "text/plain" } }));
    const result = await fetchSkillText("https://example.com/a.md", { fetch });
    expect(!result.ok && result.error.code).toBe("too_large");
    // 32 chunks fill the cap; the reader has read at most a few more, not all 4096.
    expect(pulled).toBeLessThan(skillLimits.maxChars / 1024 + 8);
  });

  test("a file of exactly the cap is accepted and one character more is not", async () => {
    const exact = await fetchSkillText("https://example.com/a.md", { fetch: fetchWith(() => new Response("a".repeat(skillLimits.maxChars))).fetch });
    expect(exact.ok).toBe(true);
    const over = await fetchSkillText("https://example.com/a.md", { fetch: fetchWith(() => new Response("a".repeat(skillLimits.maxChars + 1))).fetch });
    expect(!over.ok && over.error.code).toBe("too_large");
  });

  test("a declared length far over the cap is refused before the body is read", async () => {
    let pulled = 0;
    const { fetch } = fetchWith(() => new Response(streamOf([bytes("x")], () => pulled++), { headers: { "content-length": "9999999" } }));
    const result = await fetchSkillText("https://example.com/a.md", { fetch });
    expect(!result.ok && result.error.code).toBe("too_large");
    // A stream reads one chunk ahead on its own; the reader asks for none.
    expect(pulled).toBeLessThanOrEqual(1);
  });

  test("text that is not UTF-8 is refused, and a character split across chunks is read whole", async () => {
    const bad = await fetchSkillText("https://example.com/a.md", { fetch: fetchWith(() => new Response(new Uint8Array([0x2d, 0xff, 0xfe, 0x80]))).fetch });
    expect(!bad.ok && bad.error.code).toBe("invalid_text");
    const euro = bytes("a€b");
    const split = await fetchSkillText("https://example.com/a.md", { fetch: fetchWith(() => new Response(streamOf([euro.slice(0, 2), euro.slice(2)]))).fetch });
    expect(split.ok && split.value.text).toBe("a€b");
    const cut = await fetchSkillText("https://example.com/a.md", { fetch: fetchWith(() => new Response(streamOf([euro.slice(0, 2)]))).fetch });
    expect(!cut.ok && cut.error.code).toBe("invalid_text");
  });

  test("a host that does not answer, or stops sending, hits the deadline", async () => {
    const hanging: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    const silent = await fetchSkillText("https://example.com/a.md", { fetch: hanging, timeoutMs: 50 });
    expect(!silent.ok && silent.error.code).toBe("timed_out");

    // A body that never ends, from a stream that ignores the signal.
    const stalled = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(bytes("---\nname: Slow\n")), pull: () => new Promise<void>(() => undefined) });
    const slow = await fetchSkillText("https://example.com/a.md", { fetch: fetchWith(() => new Response(stalled)).fetch, timeoutMs: 50 });
    expect(!slow.ok && slow.error.code).toBe("timed_out");
  });
});

describe("hostile addresses and bodies", () => {
  test("a few hundred KB of address, and of odd characters, is refused within the time budget with the module's own error", async () => {
    const worst = ["https://github.com/" + "a/".repeat(150_000), "https://example.com/" + "%".repeat(300_000), "https://" + ".".repeat(300_000), "https://github.com/a/b/blob/" + "../".repeat(100_000) + "x.md"];
    for (const input of worst) skillAddress(input);
    const { ms } = await timeFastestAsync(async () => {
      for (const input of worst) {
        const result = skillAddress(input);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe("address_too_long");
      }
    });
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  test("hundreds of KB of one-byte chunks, or of lines, stop at the cap within the time budget", async () => {
    const make = () => {
      const chunks = Array.from({ length: 300_000 }, () => bytes("<"));
      return new Response(streamOf(chunks));
    };
    await fetchSkillText("https://example.com/a.md", { fetch: fetchWith(make).fetch });
    const { ms, value } = await timeFastestAsync(() => fetchSkillText("https://example.com/a.md", { fetch: fetchWith(make).fetch }));
    expect(!value.ok && value.error.code).toBe("too_large");
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
