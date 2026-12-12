// How the adapter maps HTTP onto the DocumentStore contract, beyond what the kit checks.
import { isBackendError } from "@molat/backend";
import { describe, expect, it } from "vitest";
import { createRestDocumentStore, errorFor } from "../src/rest-document-store.ts";

function kindOf(error: unknown): string {
  return isBackendError(error) ? error.kind : String(error);
}

describe("REST DocumentStore adapter", () => {
  it("maps HTTP statuses to BackendError kinds", () => {
    const kinds = [401, 403, 404, 409, 412, 413, 429, 500, 503, 400].map((status) => errorFor({ status, headers: new Headers() }).kind);
    expect(kinds).toEqual(["unauthorized", "forbidden", "not-found", "conflict", "conflict", "too-large", "rate-limited", "unavailable", "unavailable", "invalid"]);
  });

  it("passes Retry-After on as retryAfterMs", () => {
    expect(errorFor({ status: 429, headers: new Headers({ "retry-after": "3" }) }).retryAfterMs).toBe(3000);
    expect(errorFor({ status: 429, headers: new Headers({ "retry-after": "soon" }) }).retryAfterMs).toBeUndefined();
  });

  it("reports a network failure as offline", async () => {
    const store = createRestDocumentStore({ baseUrl: "http://backend", fetch: () => Promise.reject(new TypeError("fetch failed")) });
    expect(kindOf(await store.load("a").catch((error: unknown) => error))).toBe("offline");
  });

  it("asks for a fresh token once after a 401, and stops after a second", async () => {
    const seen: string[] = [];
    let tokenCount = 0;
    const store = createRestDocumentStore({
      baseUrl: "http://backend/",
      identity: { token: async () => `token-${++tokenCount}` },
      fetch: async (url, init) => {
        seen.push(`${String(url)} ${new Headers(init?.headers).get("authorization")}`);
        return new Response(null, { status: 401 });
      },
    });
    expect(kindOf(await store.load("a b").catch((error: unknown) => error))).toBe("unauthorized");
    expect(seen).toEqual(["http://backend/documents/a%20b Bearer token-1", "http://backend/documents/a%20b Bearer token-2"]);
  });

  it("sends If-None-Match to create and If-Match to save on a version", async () => {
    const conditions: (string | null)[] = [];
    const store = createRestDocumentStore({
      baseUrl: "http://backend",
      fetch: async (_url, init) => {
        const headers = new Headers(init?.headers);
        conditions.push(headers.get("if-none-match") ?? headers.get("if-match"));
        return Response.json({ version: "v2" });
      },
    });
    await store.save("a", { blocks: [] }, null);
    await store.save("a", { blocks: [] }, "v1");
    expect(conditions).toEqual(["*", "v1"]);
  });

  it("refuses an answer that isn't a document as invalid", async () => {
    const store = createRestDocumentStore({ baseUrl: "http://backend", fetch: async () => Response.json({ doc: "nope", version: "v1" }) });
    expect(kindOf(await store.load("a").catch((error: unknown) => error))).toBe("invalid");
  });
});
