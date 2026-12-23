// Uploads that are not images: what is accepted for each kind, what it is served as, and reading a part of one.
import { afterEach, describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createMemoryAssetStorage, type AssetStorage } from "../src/assets.ts";
import { createTokenAuthorizer, signToken } from "../src/auth.ts";
import { playableExtensionOf } from "../src/media.ts";
import { createCollabServer, type CollabServer } from "../src/server.ts";
import { createMemoryStore } from "./collab-client.ts";

const secret = "unit-test-secret-unit-test-secret";
const servers: CollabServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function start(storage: AssetStorage = createMemoryAssetStorage()): Promise<string> {
  const server = createCollabServer({
    store: createMemoryStore(), authorize: createTokenAuthorizer(secret), maxMessageBytes: 64 * 1024, flushIntervalMs: 5, compactAfterUpdates: 1000, roomIdleMs: 0,
    assets: { rate: { perSecond: 1000, burst: 1000 }, maxBytes: 4096, storage },
  });
  servers.push(server);
  return `http://127.0.0.1:${(await server.listen(0, "127.0.0.1")).port}`;
}

const upload = (base: string, kind: string, body: Uint8Array<ArrayBuffer>) =>
  fetch(`${base}/assets/d1?kind=${kind}`, { method: "POST", headers: { authorization: `Bearer ${signToken(secret, { sub: "ana", doc: "d1", access: "edit", exp: Math.floor(Date.now() / 1000) + 60 })}` }, body });
const uploaded = async (base: string, kind: string, body: Uint8Array<ArrayBuffer>) => ((await (await upload(base, kind, body)).json()) as { url: string }).url;
const latin1 = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0));

const samples: readonly [string, string, string][] = [
  ["mp4", "video/mp4", "\0\0\0\x18ftypisom\0\0\0\0"],
  ["mov", "video/quicktime", "\0\0\0\x18ftypqt  \0\0\0\0"],
  ["webm", "video/webm", "\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\x82\x84webm"],
  ["m4a", "audio/mp4", "\0\0\0\x18ftypM4A \0\0\0\0"],
  ["mp3", "audio/mpeg", "ID3\x04"],
  ["mp3", "audio/mpeg", "\xff\xfb\x90\x64"],
  ["aac", "audio/aac", "\xff\xf1\x50\x80"],
  ["wav", "audio/wav", "RIFF\0\0\0\0WAVEfmt "],
  ["ogg", "audio/ogg", "OggS\0"],
  ["flac", "audio/flac", "fLaC\0"],
];
const page = latin1("<!doctype html><script>1</script>");

describe("a video or a sound", () => {
  it.each(samples)("is stored as %s and served as %s, told by its bytes", async (extension, type, text) => {
    const base = await start();
    for (const kind of ["video", "audio"]) {
      const url = await uploaded(base, kind, latin1(text));
      expect(url).toMatch(new RegExp(`^/assets/d1/[0-9a-f]{32}\\.${extension}$`));
      const served = await fetch(`${base}${url}?name=x.html`);
      expect(served.status).toBe(200);
      expect(Object.fromEntries(served.headers)).toMatchObject({ "content-type": type, "x-content-type-options": "nosniff", "accept-ranges": "bytes" });
      expect(served.headers.get("content-disposition")).toMatch(/^inline; filename="[0-9a-f]{32}\.\w+"$/);
      expect(served.headers.get("content-security-policy")).toContain("sandbox");
    }
  });

  it("is refused with 415 when a browser doesn't play it, and without a kind as before", async () => {
    const base = await start();
    for (const body of [page, latin1("\0\0\0\x18ftypavif"), latin1("\0\0\0\x18ftypheic"), latin1("RIFF\0\0\0\0WEBP"), latin1("\x1a\x45\xdf\xa3\x42\x82\x88matroska"), new Uint8Array([0xff]), new Uint8Array()]) {
      expect((await upload(base, "video", body)).status).toBe(415);
      expect((await upload(base, "audio", body)).status).toBe(415);
    }
    expect((await upload(base, "image", latin1("ID3\x04"))).status).toBe(415);
    for (const kind of ["", "page", "constructor"]) expect((await upload(base, kind, latin1("ID3\x04"))).status).toBe(400);
  });

  it("is told by a bounded look at the start", () => {
    for (const text of ["\x1a\x45\xdf\xa3", "ftyp", "\xff"]) expect(timeFastest(() => playableExtensionOf(latin1(text.repeat(200_000)))).ms).toBeLessThan(timeBudgetMs());
  });
});

describe("any other file", () => {
  it("can be taken back by its uploader while the document doesn't use it, as a video can", async () => {
    const base = await start();
    const headers = { authorization: `Bearer ${signToken(secret, { sub: "ana", doc: "d1", access: "edit", exp: Math.floor(Date.now() / 1000) + 60 })}` };
    for (const address of [`${await uploaded(base, "file", page)}?name=a.html`, await uploaded(base, "video", latin1(samples[0]![2]))]) {
      expect((await fetch(base + address, { method: "DELETE", headers })).status).toBe(204);
      expect((await fetch(base + address)).status).toBe(404);
    }
  });

  it("takes any bytes and is only ever a download, saved under the name its link asks for", async () => {
    const base = await start();
    const url = await uploaded(base, "file", page);
    expect(url).toMatch(/\.bin$/);
    const saved = async (query: string) => {
      const served = await fetch(`${base}${url}${query}`);
      expect(served.headers.get("content-type")).toBe("application/octet-stream");
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(page);
      return served.headers.get("content-disposition")!.replace(/[0-9a-f]{32}/, "ID");
    };
    expect(await saved("")).toBe('attachment; filename="ID.bin"');
    expect(await saved(`?name=${encodeURIComponent("Résumé (1)'s.pdf")}`)).toBe(`attachment; filename="ID.bin"; filename*=UTF-8''R%C3%A9sum%C3%A9%20%281%29%27s.pdf`);
    expect(await saved(`?name=${encodeURIComponent('a\r\nSet-Cookie: x";\u202efdp.exe')}`)).toBe(`attachment; filename="ID.bin"; filename*=UTF-8''a%20Set-Cookie%3A%20x%22%3Bfdp.exe`);
    expect(await saved("?name=%ff%ed%a0%80")).toMatch(/^attachment; filename="ID\.bin"; filename\*=UTF-8''[%A-F0-9]+$/);
  });

  it("keeps the size cap", async () => {
    expect((await upload(await start(), "file", new Uint8Array(4097))).status).toBe(413);
  });
});

describe("a part of a file", () => {
  const body = latin1("fLaC456789");
  const read = async (range: string, storage?: AssetStorage) => {
    const base = await start(storage);
    const served = await fetch(`${base}${await uploaded(base, "audio", body)}`, { headers: { range } });
    return [served.status, served.headers.get("content-range"), await served.text()];
  };

  it.each<[string, unknown[]]>([
    ["bytes=0-", [206, "bytes 0-9/10", "fLaC456789"]],
    ["bytes=4-6", [206, "bytes 4-6/10", "456"]],
    ["bytes=8-900", [206, "bytes 8-9/10", "89"]],
    ["bytes=-3", [206, "bytes 7-9/10", "789"]],
    ["bytes=-900", [206, "bytes 0-9/10", "fLaC456789"]],
    ["bytes=5-2", [200, null, "fLaC456789"]],
    ["bytes=0-1,4-5", [200, null, "fLaC456789"]],
    ["lines=1-2", [200, null, "fLaC456789"]],
  ])("%s", async (range, expected) => expect(await read(range)).toEqual(expected));

  it("past the end is refused with 416", async () => {
    for (const range of ["bytes=10-", "bytes=-0", "bytes=99999-100000"]) expect((await read(range)).slice(0, 2)).toEqual([416, "bytes */10"]);
  });

  it("is the whole file from a storage that can't read parts", async () => {
    const storage = createMemoryAssetStorage();
    expect(await read("bytes=4-6", { ...storage, open: (key) => storage.open(key) })).toEqual([200, null, "fLaC456789"]);
  });
});
