// The servers of the example backends, each behind one origin with the playground, as their READMEs say to deploy them.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FakeGitHub } from "../../../packages/backend-git/test/github-fake.ts";

export interface SameOrigin {
  /** The address to open: the playground, with the example's server at `/molat`. */
  readonly origin: string;
  /** While down, `/molat` answers nothing and its open streams are cut, as when the network drops. */
  setDown(isDown: boolean): void;
  close(): Promise<void>;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function stop(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Starts `createBackend`'s server on a new database, and a reverse proxy for it and the playground at `playgroundUrl`. */
export async function serveSameOrigin(playgroundUrl: string, createBackend: (databasePath: string) => Server): Promise<SameOrigin> {
  const directory = mkdtempSync(join(tmpdir(), "molat-e2e-backend-"));
  const backend = createBackend(join(directory, "molat.sqlite"));
  const backendUrl = `http://127.0.0.1:${await listen(backend)}`;
  let isDown = false;

  const proxy = createServer((incoming, outgoing) => {
    const isBackend = incoming.url!.startsWith("/molat/");
    if (isBackend && isDown) return void incoming.destroy();
    const target = isBackend ? new URL(incoming.url!.slice("/molat".length), backendUrl) : new URL(incoming.url!, playgroundUrl);
    const passed = request(target, { method: incoming.method, headers: { ...incoming.headers, host: target.host } }, (answer) => {
      outgoing.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(outgoing);
      answer.on("error", () => outgoing.destroy());
    });
    passed.on("error", () => outgoing.destroy());
    outgoing.on("close", () => passed.destroy());
    incoming.pipe(passed);
  });

  return {
    origin: `http://127.0.0.1:${await listen(proxy)}`,
    setDown(value) {
      isDown = value;
      if (isDown) backend.closeAllConnections();
    },
    async close() {
      await stop(proxy);
      await stop(backend);
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

/** An in-memory GitHub as an HTTP server, for `serveSameOrigin`. */
export function createGitHubServer(github: FakeGitHub): Server {
  return createServer(async (incoming, outgoing) => {
    let body = "";
    for await (const chunk of incoming.setEncoding("utf8")) body += chunk as string;
    const headers = { authorization: incoming.headers.authorization ?? "" };
    const answer = await github.fetch(`https://api.github.com${incoming.url!}`, { method: incoming.method!, headers, ...(body === "" ? {} : { body }) });
    outgoing.writeHead(answer.status, Object.fromEntries(answer.headers));
    outgoing.end(await answer.text());
  });
}
