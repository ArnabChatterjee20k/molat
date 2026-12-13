// The adapter alone, against a stub fetch: how HTTP answers become BackendErrors, and the caps on what it reads.
import { isBackendError, type BackendErrorKind } from "@molat/backend";
import { describe, expect, it } from "vitest";
import { createRestDocumentStore } from "../src/index.ts";

const doc = { blocks: [{ id: "b1", type: "paragraph", content: [{ text: "hi" }] }] };

function storeAnswering(answer: (request: Request) => Response | Promise<Response>, tokens: string[] = ["t1", "t2"]) {
  const seen: Request[] = [];
  let issued = 0;
  const store = createRestDocumentStore({
    baseUrl: "https://backend.test",
    token: async () => tokens[Math.min(issued++, tokens.length - 1)]!,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      seen.push(request);
      return answer(request);
    },
    timeoutMs: 200,
  });
  return { store, seen };
}

async function kindOf(promise: Promise<unknown>): Promise<BackendErrorKind> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!isBackendError(error)) throw new Error(`expected a BackendError, got ${String(error)}`);
  return error.kind;
}

describe("REST DocumentStore adapter", () => {
  it.each([
    [400, "invalid"],
    [403, "forbidden"],
    [404, "not-found"],
    [409, "conflict"],
    [412, "conflict"],
    [413, "too-large"],
    [429, "rate-limited"],
    [500, "unavailable"],
    [503, "unavailable"],
  ] as const)("maps a save answered %i to %s", async (status, kind) => {
    const { store } = storeAnswering(() => new Response("{}", { status }));
    expect(await kindOf(store.save("d1", doc, "v1"))).toBe(kind);
  });

  it("reads Retry-After into retryAfterMs", async () => {
    const { store } = storeAnswering(() => new Response("{}", { status: 429, headers: { "Retry-After": "3" } }));
    const error = await store.save("d1", doc, "v1").catch((reason: unknown) => reason);
    expect(isBackendError(error) && error.retryAfterMs).toBe(3000);
  });

  it("retries a 401 once with a fresh token, then reports unauthorized", async () => {
    const { store, seen } = storeAnswering(() => new Response("{}", { status: 401 }));
    expect(await kindOf(store.load("d1"))).toBe("unauthorized");
    expect(seen.map((request) => request.headers.get("Authorization"))).toEqual(["Bearer t1", "Bearer t2"]);
  });

  it("succeeds when the fresh token is accepted", async () => {
    const { store } = storeAnswering((request) =>
      request.headers.get("Authorization") === "Bearer t2" ? Response.json({ doc, version: "v1", isReadOnly: false }) : new Response("{}", { status: 401 }),
    );
    expect((await store.load("d1"))?.version).toBe("v1");
  });

  it("reports a network failure and a timeout as offline", async () => {
    const failing = storeAnswering(() => Promise.reject(new TypeError("fetch failed")));
    expect(await kindOf(failing.store.load("d1"))).toBe("offline");
    const hanging = createRestDocumentStore({
      baseUrl: "https://backend.test",
      timeoutMs: 50,
      fetch: (_input, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
    });
    expect(await kindOf(hanging.load("d1"))).toBe("offline");
  });

  it("sends the version as a precondition, and If-None-Match for a create", async () => {
    const { store, seen } = storeAnswering(() => Response.json({ version: "v2" }));
    await store.save("d1", doc, "v1");
    await store.save("d2", doc, null);
    expect(seen[0]!.headers.get("If-Match")).toBe('"v1"');
    expect(seen[1]!.headers.get("If-None-Match")).toBe("*");
    expect(seen[1]!.headers.get("If-Match")).toBeNull();
  });

  it("puts the document id in the path, escaped", async () => {
    const { store, seen } = storeAnswering(() => new Response(null, { status: 404 }));
    await store.load("a/../b?c");
    expect(new URL(seen[0]!.url).pathname).toBe("/documents/a%2F..%2Fb%3Fc");
  });

  it("refuses a document over the cap without sending it", async () => {
    const { store, seen } = storeAnswering(() => Response.json({ version: "v2" }));
    const big = { blocks: [{ id: "b1", type: "paragraph", content: [{ text: "x".repeat(2 * 1024 * 1024) }] }] };
    expect(await kindOf(store.save("d1", big, null))).toBe("too-large");
    expect(seen).toHaveLength(0);
  });

  it("reports a malformed, too deep or too big load as invalid or too-large, never a stray throw", async () => {
    const answers = [
      ["not json", "invalid"],
      [JSON.stringify({ doc: { blocks: "no" }, version: "v1" }), "invalid"],
      [JSON.stringify({ doc, version: 7 }), "invalid"],
      [`{"doc":{"blocks":[${"[".repeat(10_000)}${"]".repeat(10_000)}]},"version":"v1"}`, "invalid"],
      [JSON.stringify({ doc: { blocks: ["x".repeat(2 * 1024 * 1024)] }, version: "v1" }), "too-large"],
    ] as const;
    for (const [body, kind] of answers) {
      const { store } = storeAnswering(() => new Response(body, { status: 200 }));
      expect(await kindOf(store.load("d1"))).toBe(kind);
    }
  });
});
