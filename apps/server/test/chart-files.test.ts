// The files of charts in a slides download: fetched by the process that writes the deck, from public addresses only.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { strFromU8, unzipSync } from "fflate";
import * as Y from "yjs";
import { DATA_FILE_LIMITS } from "@molat/charts";
import type { Block, Operation } from "@molat/engine";
import { bindYDoc } from "@molat/sync";
import { publicChartFiles } from "../src/chart-files.ts";
import { createSlidesWriter } from "../src/slides-writer.ts";

let host: Server;
let port = 0;
const folder = mkdtempSync(join(tmpdir(), "molat-chart-files-"));
const answers = new Map<string, { type?: string; body: string | Buffer; status?: number }>();
const asked: string[] = [];

beforeAll(async () => {
  host = createServer((request, response) => {
    asked.push(request.url!);
    const { type, body, status = 200 } = answers.get(request.url!) ?? { body: "", status: 404 };
    response.writeHead(status, type === undefined ? {} : { "content-type": type }).end(body);
  });
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  port = (host.address() as AddressInfo).port;
});
afterAll(async () => {
  rmSync(folder, { recursive: true });
  host.closeAllConnections();
  await new Promise((resolve) => host.close(resolve));
});

const at = (path: string) => `http://files.test:${port}${path}`;
const chart = (id: string, path: string): Block => ({ id, type: "chart", attrs: { spec: { version: 1, type: "column", x: "Region", y: ["Sales"], title: `Title ${id}`, alt: `Alt ${id}` }, csv: "", file: { url: at(path) } } });
function stateOf(blocks: Block[]): Uint8Array {
  const ydoc = new Y.Doc();
  const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  binding.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
  binding.destroy();
  return Y.encodeStateAsUpdate(ydoc);
}
const slidesOf = (deck: Uint8Array): string => {
  const files = unzipSync(deck);
  return Object.keys(files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).map((name) => strFromU8(files[name]!)).join("");
};

/** The program's deck writing, with a policy that lets it reach this test's host. */
function writerFor(testHost: boolean) {
  if (!testHost) return createSlidesWriter();
  const program = join(folder, "write.ts");
  const source = (name: string) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
  writeFileSync(
    program,
    `import { writeSlides } from ${source("slides-deck.ts")};
import { publicChartFiles } from ${source("chart-files.ts")};
await writeSlides(JSON.parse(process.argv[2]!), publicChartFiles({ resolve: async () => ["127.0.0.1"], isAllowedAddress: () => true, ports: [${port}] }));`,
  );
  return createSlidesWriter({}, program);
}
const never = new AbortController().signal;

describe("charts with a data file in a slides download", { timeout: 60_000 }, () => {
  it("are drawn from the file, and one whose file can't be loaded is its title", async () => {
    answers.set("/sales.csv", { type: "text/csv", body: "Region,Sales\nNorth,10\nSouth,20\n" });
    const state = stateOf([chart("a", "/sales.csv"), chart("b", "/gone.csv")]);
    const slides = slidesOf(await writerFor(true).write(async () => state, { hasChartFiles: true }, never));
    expect(slides).toContain('descr="Alt a"');
    expect(slides).not.toContain('descr="Alt b"');
    expect(slides).toContain("Title b");
  });

  it("are their title, and nothing is fetched, when chart files are off or the address is not public", async () => {
    const state = stateOf([chart("a", "/sales.csv")]);
    asked.length = 0;
    expect(slidesOf(await writerFor(true).write(async () => state, {}, never))).toContain("Title a");
    const local: Block = { ...chart("a", ""), attrs: { ...chart("a", "").attrs, file: { url: `http://127.0.0.1:${port}/sales.csv` } } };
    const slides = slidesOf(await writerFor(false).write(async () => stateOf([local]), { hasChartFiles: true }, never));
    expect(slides).toContain("Title a");
    expect(slides).not.toContain("descr=");
    expect(asked).toEqual([]);
  });

  it("stay inside the memory the program has, with files of the largest size", async () => {
    // Five characters a cell and as many cells as a file may have: the most memory for its bytes.
    const row = `${Array.from({ length: 10 }, () => "1234").join()}\n`;
    const largest = `${Array.from({ length: 10 }, (_, i) => (i === 0 ? "Region" : i === 1 ? "Sales" : `c${i}`)).join()}\n${row.repeat(Math.floor((DATA_FILE_LIMITS.maxBytes - 100) / row.length))}`;
    const blocks = Array.from({ length: 6 }, (_, i) => {
      answers.set(`/large${i}.csv`, { type: "text/csv", body: largest });
      return chart(`c${i}`, `/large${i}.csv`);
    });
    const slides = slidesOf(await writerFor(true).write(async () => stateOf(blocks), { hasChartFiles: true }, never));
    expect(slides).toContain('descr="Alt c0"');
    expect(slides).toContain("Title c5");
  });
});

describe("publicChartFiles", () => {
  it("gives all files of a deck five seconds together, because other downloads wait for it", async () => {
    // The time is up at once here, and what was asked for is checked.
    const limits: number[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      limits.push(ms);
      return AbortSignal.abort(new Error("late"));
    });
    try {
      const load = publicChartFiles({ resolve: async () => ["127.0.0.1"], isAllowedAddress: () => true, ports: [port] });
      for (const path of ["/a.csv", "/b.csv", "/c.csv"]) await expect(load({ url: at(path) }, { signal: never })).rejects.toMatchObject({ code: "data_unavailable" });
    } finally {
      timeout.mockRestore();
    }
    expect(limits).toEqual([5_000]);
  });

  const loadAt = (path: string) => publicChartFiles({ resolve: async () => ["127.0.0.1"], isAllowedAddress: () => true, ports: [port] })({ url: at(path) }, { signal: never });

  it("keeps the limits and checks of a data file, and accepts a host that names no type", async () => {
    answers.set("/untyped.csv", { body: "a,b\n1,2\n" });
    expect((await loadAt("/untyped.csv")).rowCount).toBe(1);
    answers.set("/page", { type: "text/html", body: "<p>" });
    answers.set("/huge.csv", { type: "text/csv", body: "x".repeat(DATA_FILE_LIMITS.maxBytes + 1) });
    for (const path of ["/page", "/huge.csv", "/none.csv"]) await expect(loadAt(path), path).rejects.toMatchObject({ code: "data_unavailable" });
    await expect(publicChartFiles()({ url: "http://127.0.0.1/a.csv" }, { signal: never })).rejects.toMatchObject({ code: "data_unavailable" });
  });
});
