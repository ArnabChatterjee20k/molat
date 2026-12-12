// The example server reads untrusted bodies in bounded time and refuses what it can't store.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../../test-support/time-budget.ts";
import { isNestedAtMost, startRestServer, type RestServer } from "../src/server.ts";

const directory = mkdtempSync(join(tmpdir(), "molat-rest-server-"));
let server: RestServer;

beforeAll(async () => {
  server = await startRestServer({ directory, users: new Map([["t", { id: "u" }]]), maxDocumentBytes: 512 * 1024 });
});

afterAll(async () => {
  await server.crash();
  rmSync(directory, { recursive: true, force: true });
});

function put(documentId: string, body: string, headers: Record<string, string> = { "if-none-match": "*" }) {
  return fetch(`${server.url}/documents/${encodeURIComponent(documentId)}`, { method: "PUT", headers: { authorization: "Bearer t", ...headers }, body });
}

describe("REST example server", () => {
  it("counts nesting outside strings only", () => {
    expect(isNestedAtMost('{"a":[[1]]}', 3)).toBe(true);
    expect(isNestedAtMost('{"a":[[[1]]]}', 3)).toBe(false);
    expect(isNestedAtMost('{"a":"[[[[\\"[["}', 1)).toBe(true);
  });

  it("refuses deep nesting and oversize bodies within the time budget", async () => {
    const deep = `{"blocks":${"[".repeat(400_000)}`;
    const huge = `{"blocks":[],"x":"${"a".repeat(600 * 1024)}"}`;
    await put("warm-up", deep);
    const started = performance.now();
    const [deepStatus, hugeStatus] = await Promise.all([put("deep", deep).then((r) => r.status), put("huge", huge).then((r) => r.status)]);
    expect(performance.now() - started).toBeLessThan(timeBudgetMs());
    expect([deepStatus, hugeStatus]).toEqual([413, 413]);
  });

  it("refuses ids it can't use as a file name, a body that isn't a document, and a save without a condition", async () => {
    expect((await put("../escape", '{"blocks":[]}')).status).toBe(404);
    expect((await put("a".repeat(65), '{"blocks":[]}')).status).toBe(404);
    expect((await put("not-json", "{")).status).toBe(400);
    expect((await put("not-a-doc", '{"text":"x"}')).status).toBe(400);
    expect((await put("unconditional", '{"blocks":[]}', {})).status).toBe(428);
    expect(readdirSync(directory)).toEqual([]);
  });
});
