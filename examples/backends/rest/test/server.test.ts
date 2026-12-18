// The server against hostile requests: they are refused with their status, within the time budget.
import { mkdtempSync, rmSync } from "node:fs";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { timeBudgetMs } from "../../../../test-support/time-budget.ts";
import { isDocShaped, isNestingWithin, parseJson } from "../src/json.ts";
import { createRestServer } from "../src/server.ts";
import { accessFor, tokens, userFor } from "./accounts.ts";

const directory = mkdtempSync(join(tmpdir(), "molat-rest-"));
const server = createRestServer({ databasePath: join(directory, "documents.sqlite"), userFor, accessFor, maxDocumentBytes: 512 * 1024 });
let baseUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(directory, { recursive: true, force: true });
});

function put(path: string, body: string, headers: Record<string, string> = { "If-None-Match": "*" }): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { method: "PUT", body, headers: { Authorization: `Bearer ${tokens.editor}`, ...headers } });
}

describe("REST example server", () => {
  it("refuses deep nesting, unmatched openers and non-documents with 400, within the time budget", async () => {
    const hostile = [`{"blocks":[${"[".repeat(200_000)}]}`, `{"blocks":[${"{".repeat(200_000)}`, `{"blocks":["${'\\"'.repeat(100_000)}`, "[]", "null"];
    await put("/documents/warm-up", hostile[0]!);
    for (const [index, body] of hostile.entries()) {
      const started = performance.now();
      const response = await put(`/documents/hostile-${index}`, body);
      expect(response.status).toBe(400);
      expect(performance.now() - started).toBeLessThan(timeBudgetMs());
    }
  });

  it("refuses a body over the cap with 413 and stores nothing", async () => {
    const response = await put("/documents/big", JSON.stringify({ blocks: ["x".repeat(600 * 1024)] }));
    expect(response.status).toBe(413);
    const after = await fetch(`${baseUrl}/documents/big`, { headers: { Authorization: `Bearer ${tokens.editor}` } });
    expect(after.status).toBe(404);
  });

  it("refuses a body that isn't valid UTF-8 with 400 and stores nothing", async () => {
    // Decoded leniently, each 0xFF byte would become U+FFFD (3 bytes), so a body at the cap would be stored at
    // about 3x the cap and every later load would be refused as too large.
    const invalid = new Uint8Array(500 * 1024).fill(0xff);
    const body = Buffer.concat([Buffer.from('{"blocks":["'), invalid, Buffer.from('"]}')]);
    const response = await fetch(`${baseUrl}/documents/not-utf8`, {
      method: "PUT",
      body,
      headers: { Authorization: `Bearer ${tokens.editor}`, "If-None-Match": "*" },
    });
    expect(response.status).toBe(400);
    const after = await fetch(`${baseUrl}/documents/not-utf8`, { headers: { Authorization: `Bearer ${tokens.editor}` } });
    expect(after.status).toBe(404);
  });

  it("refuses ids outside [A-Za-z0-9_-]{1,64}, and treats built-in names as plain ids", async () => {
    expect((await put("/documents/a.b", '{"blocks":[]}')).status).toBe(400);
    expect((await put(`/documents/${"a".repeat(65)}`, '{"blocks":[]}')).status).toBe(400);
    expect((await put("/documents/__proto__", '{"blocks":[]}')).status).toBe(200);
    const loaded = await fetch(`${baseUrl}/documents/constructor`, { headers: { Authorization: `Bearer ${tokens.editor}` } });
    expect(loaded.status).toBe(404);
  });

  it("asks for a precondition on a save", async () => {
    expect((await put("/documents/no-precondition", '{"blocks":[]}', {})).status).toBe(428);
  });

  it("scans a few hundred KB of worst-case JSON within the time budget", () => {
    const text = `"${"\\".repeat(400_000)}${"[".repeat(400_000)}`;
    isNestingWithin(text, 128);
    const started = performance.now();
    expect(isNestingWithin("[".repeat(400_000), 128)).toBe(false);
    expect(isNestingWithin(text, 128)).toBe(true);
    expect(performance.now() - started).toBeLessThan(timeBudgetMs());
  });
});

/** Sends a GET for `target` exactly as given (no client normalising it) and returns the status line. */
function rawRequest(target: string): Promise<string> {
  const port = (server.address() as AddressInfo).port;
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
    let answer = "";
    socket.on("data", (chunk) => (answer += chunk.toString()));
    socket.on("end", () => resolve(answer.split("\r\n")[0]!));
    socket.on("error", reject);
  });
}

describe("REST example server, request targets", () => {
  it("answers 400 without logging an error for a target that isn't a URL, before the auth check", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // "//" is a URL with an empty host once resolved against the server's base, which the URL parser refuses.
      expect(await rawRequest("//")).toBe("HTTP/1.1 400 Bad Request");
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
});

describe("REST example JSON reader", () => {
  function timed(read: () => unknown): { value: unknown; ms: number } {
    read(); // warm-up
    const start = performance.now();
    const value = read();
    return { value, ms: performance.now() - start };
  }

  it.each([
    ["400 KB of openers with no closers", "[".repeat(400_000)],
    ["400 KB of alternating object and array openers", '{"a":['.repeat(66_000)],
    ["400 KB of escaped backslashes in an unclosed string", `{"blocks":["${"\\\\".repeat(200_000)}`],
    ["400 KB of escaped quotes in an unclosed string", `"${'\\"'.repeat(200_000)}`],
    ["400 KB of unmatched closers", "]}".repeat(200_000)],
  ])("parseJson refuses %s within the time budget", (_name, text) => {
    const { value, ms } = timed(() => parseJson(text));
    expect(value).toBeUndefined();
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("parses a few hundred KB of long strings and many keys within the time budget", () => {
    const wide = JSON.stringify({ blocks: ["x".repeat(300_000)], ...Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`key${index}`, index])) });
    const { value, ms } = timed(() => parseJson(wide));
    expect(isDocShaped(value)).toBe(true);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("answers not-a-document for deep nesting just under the cap, and for a lone value", () => {
    expect(isDocShaped(parseJson(`{"blocks":${"[".repeat(120)}${"]".repeat(120)}}`))).toBe(true);
    expect(isDocShaped(parseJson(`{"blocks":${"[".repeat(130)}${"]".repeat(130)}}`))).toBe(false);
    expect(isDocShaped(parseJson("[]"))).toBe(false);
  });
});
