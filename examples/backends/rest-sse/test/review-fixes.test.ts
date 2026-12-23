// Regression tests for what review found: a silent stream is dropped, a stream that stops reading is cut, and a
// presence state is published again on the new stream after a reconnect, whatever was in flight on the old one.
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBackendError, type PresencePeer } from "@molat/backend";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { followEventStream } from "../src/event-stream.ts";
import { createSsePresenceChannel } from "../src/index.ts";
import { createSyncServer } from "../src/server.ts";
import { accessFor, tokenFor, userFor } from "./accounts.ts";

const directory = mkdtempSync(join(tmpdir(), "molat-rest-sse-fixes-"));
const server = createSyncServer({ databasePath: join(directory, "documents.sqlite"), userFor, accessFor });
let baseUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(directory, { recursive: true, force: true });
});

describe("review fixes", () => {
  it("drops a stream that goes silent, though no error says so", async () => {
    const hello = new TextEncoder().encode('event: hello\ndata: {"peerId":"p","isReadOnly":false,"maxUpdateBytes":8}\n\n');
    const silent: typeof fetch = async () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(hello) }));
    const dropped = await new Promise<string>((resolve) => {
      const stop = followEventStream({ baseUrl: "https://backend.test", fetch: silent }, "/events", {
        onHello: () => {},
        onEvent: () => {},
        onDown(error) {
          stop();
          resolve(isBackendError(error) ? error.kind : "not a BackendError");
        },
      }, 1024, 100);
    });
    expect(dropped).toBe("offline");
  });

  it("counts the silence from the last thing the stream sent, not from its start", async () => {
    const encoder = new TextEncoder();
    let lastSentAt = 0;
    const talking: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            for (let ping = 0; ping < 5; ping++) {
              controller.enqueue(encoder.encode(": ping\n\n"));
              lastSentAt = performance.now();
              await new Promise((resolve) => setTimeout(resolve, 60));
            }
          },
        }),
      );
    const droppedAt = await new Promise<number>((resolve) => {
      const stop = followEventStream({ baseUrl: "https://backend.test", fetch: talking }, "/events", {
        onHello: () => {},
        onEvent: () => {},
        onDown() {
          stop();
          resolve(performance.now());
        },
      }, 1024, 200);
    });
    expect(lastSentAt).toBeGreaterThan(0);
    expect(droppedAt - lastSentAt).toBeGreaterThan(190);
  });

  it("cuts a stream whose client stops reading, instead of buffering for it", async () => {
    const headers = { Authorization: `Bearer ${tokenFor("editor-cut")}` };
    const stream = await fetch(`${baseUrl}/documents/unread/events?for=updates`, { headers });
    const reader = stream.body!.getReader();
    await reader.read(); // the hello; nothing more is read while 40 updates of 512 KiB are relayed
    for (let i = 0; i < 40; i++) await fetch(`${baseUrl}/documents/unread/updates`, { method: "POST", headers, body: new Uint8Array(512 * 1024) });
    let received = 0;
    let ended = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
      }
      ended = true;
    } catch {
      ended = true;
    }
    expect(ended).toBe(true);
    expect(received).toBeLessThan(40 * 512 * 1024);
  });

  it("publishes the state again on the new stream after a reconnect, though a publish was in flight on the old one", async () => {
    let releaseHeld = () => {};
    let isHolding = true;
    let streams: AbortController[] = [];
    const alice = createSsePresenceChannel(
      {
        baseUrl,
        token: async () => tokenFor("editor-alice"),
        fetch: async (input, init) => {
          const url = String(input);
          if (url.includes("/events")) {
            const controller = new AbortController();
            streams.push(controller);
            return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal });
          }
          if (url.includes("/presence") && isHolding) {
            isHolding = false;
            await new Promise<void>((resolve) => (releaseHeld = resolve));
          }
          return fetch(input, init);
        },
      },
      "reconnect",
    );
    const bob = createSsePresenceChannel({ baseUrl, token: async () => tokenFor("editor-bob") }, "reconnect");
    let seen: readonly PresencePeer[] = [];
    bob.subscribe((peers) => (seen = peers));
    await expect.poll(() => streams.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const first = alice.publish({ step: 1 }).catch(() => {}); // held, under the first stream's peer id
    await new Promise((resolve) => setTimeout(resolve, 50));
    const old = streams;
    streams = [];
    for (const controller of old) controller.abort(); // the stream drops; the channel reconnects with a new peer id
    await expect.poll(() => streams.length, { timeout: 3000 }).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    releaseHeld(); // the held publish reaches the server under the old peer id, and is refused
    await first;
    await expect.poll(() => seen.map((peer) => peer.state.step), { timeout: 2000 }).toEqual([1]);
    alice.close();
    bob.close();
  });
});
