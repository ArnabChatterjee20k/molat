import { createEditor } from "@molat/engine";
import type { Block, Editor } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { chartBlock, ChartError, DATA_FILE_LIMITS, fetchChartData, isChartDataFile, parseChartDataFile } from "../src/index.ts";

const user = { kind: "user", id: "local" } as const;
const spec = { version: 1, type: "column", x: "Region", y: ["Sales"] };
const file = { url: "https://files.example.com/sales.csv", name: "sales.csv" };

/** A fetch that answers with `body`, as a stream of `chunk`-sized pieces, and counts the pieces read. */
function answer(body: string, init: { status?: number; type?: string | undefined; length?: number; chunk?: number } = {}): { fetch: typeof fetch; read: () => number; seen: () => RequestInit | undefined } {
  const bytes = new TextEncoder().encode(body);
  const chunk = init.chunk ?? (bytes.length || 1);
  let pieces = 0;
  let sent: RequestInit | undefined;
  const fetcher = (async (_url: string, options?: RequestInit) => {
    sent = options;
    let at = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= bytes.length) return controller.close();
        pieces++;
        controller.enqueue(bytes.slice(at, at + chunk));
        at += chunk;
      },
    });
    const headers: Record<string, string> = {};
    if (init.type !== undefined) headers["content-type"] = init.type;
    if (init.length !== undefined) headers["content-length"] = String(init.length);
    return new Response(stream, { status: init.status ?? 200, headers });
  }) as unknown as typeof fetch;
  return { fetch: fetcher, read: () => pieces, seen: () => sent };
}

const codeOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error instanceof ChartError ? error.code : `other:${String(error)}`;
  }
};

describe("a chart's data file", () => {
  it("is an http(s) address with an optional name, and nothing else", () => {
    expect(parseChartDataFile(file)).toEqual(file);
    expect(parseChartDataFile({ url: "http://example.com/a.csv" })).toEqual({ url: "http://example.com/a.csv" });
    const hostile: unknown[] = [
      null,
      "https://example.com/a.csv",
      {},
      { url: "" },
      { url: 5 },
      { url: "javascript:alert(1)" },
      { url: "data:text/csv,a,b" },
      { url: "file:///etc/passwd" },
      { url: "ftp://example.com/a.csv" },
      { url: "https://user:pass@example.com/a.csv" },
      { url: "not a url" },
      { url: "https://example.com/" + "a".repeat(2_100) },
      { url: file.url, name: "" },
      { url: file.url, name: "a\nb" },
      { url: file.url, name: "x".repeat(201) },
      { url: file.url, extra: 1 },
      { url: file.url, __proto__: { name: "x" }, constructor: 1 },
    ];
    for (const value of hostile) expect(isChartDataFile(value as never), JSON.stringify(value)?.slice(0, 60)).toBe(false);
  });

  it("is kept in a chart block's attrs, and refused when it is not a file", () => {
    const block: Block = { id: "c", type: "chart", attrs: { spec, csv: "", file } };
    expect(createEditor({ blocks: [chartBlock], doc: { blocks: [block] }, actor: user }).doc.blocks[0]!.attrs).toEqual({ spec, csv: "", file });
    expect(() => createEditor({ blocks: [chartBlock], doc: { blocks: [{ ...block, attrs: { spec, csv: "", file: { url: "javascript:1" } } }] }, actor: user })).toThrow();
  });
});

describe("the chart commands with a file", () => {
  const editorWith = (...blocks: Block[]): Editor => createEditor({ blocks: [chartBlock], doc: { blocks: [{ id: "p", type: "paragraph", content: [] }, ...blocks] }, actor: user });
  const chartOf = (editor: Editor) => editor.doc.blocks.find((block) => block.type === "chart")!;

  it("insertChart stores the file and the spec, with no data inline, and needs a spec and a safe address", () => {
    const editor = editorWith();
    expect(editor.run("insertChart", { after: "p", file, spec }).ok).toBe(true);
    expect(chartOf(editor).attrs).toEqual({ spec, csv: "", file });
    expect(editor.run("insertChart", { after: "p", file })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(editor.run("insertChart", { after: "p", file: { url: "javascript:1" }, spec })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(editor.run("insertChart", { after: "p", file, spec, csv: "a,b\n1,2" })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(editor.run("insertChart", { after: "p", file, spec: { version: 9 } })).toMatchObject({ ok: false });
  });

  it("updateChart changes the file, keeps it when only the spec changes, and csv replaces it", () => {
    const editor = editorWith({ id: "c", type: "chart", attrs: { spec, csv: "", file } });
    expect(editor.run("updateChart", { blockId: "c", spec: { ...spec, title: "T" } }).ok).toBe(true);
    expect(chartOf(editor).attrs).toEqual({ spec: { ...spec, title: "T" }, csv: "", file });
    const other = { url: "https://files.example.com/other.csv" };
    expect(editor.run("updateChart", { blockId: "c", file: other }).ok).toBe(true);
    expect(chartOf(editor).attrs).toMatchObject({ file: other, csv: "" });
    expect(editor.run("updateChart", { blockId: "c", file: null })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(editor.run("updateChart", { blockId: "c", file: other, csv: "a,b\n1,2" })).toMatchObject({ ok: false });
    expect(editor.run("updateChart", { blockId: "c", csv: "Region,Sales\nNorth,10" }).ok).toBe(true);
    expect(chartOf(editor).attrs).toEqual({ spec: { ...spec, title: "T" }, csv: "Region,Sales\nNorth,10\n" });
    // Inline data goes to a file too.
    expect(editor.run("updateChart", { blockId: "c", file }).ok).toBe(true);
    expect(chartOf(editor).attrs).toMatchObject({ csv: "", file });
  });
});

describe("fetchChartData", () => {
  const sales = "Region,Sales\nNorth,10\nSouth,20\n";

  it("reads the file as a table, with no cookies or referrer sent", async () => {
    const reply = answer(sales, { type: "text/csv; charset=utf-8" });
    const table = await fetchChartData(file, { fetch: reply.fetch });
    expect(table.columns.map((column) => column.name)).toEqual(["Region", "Sales"]);
    expect(table.rowCount).toBe(2);
    expect(reply.seen()).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer" });
  });

  it("refuses a failed fetch, a page that is not CSV, and an address that is not safe", async () => {
    expect(await codeOf(() => fetchChartData(file, { fetch: answer("nope", { status: 404 }).fetch }))).toBe("data_unavailable");
    expect(await codeOf(() => fetchChartData(file, { fetch: answer("<html></html>", { type: "text/html" }).fetch }))).toBe("data_unavailable");
    expect(await codeOf(() => fetchChartData(file, { fetch: (async () => { throw new TypeError("network"); }) as unknown as typeof fetch }))).toBe("data_unavailable");
    expect(await codeOf(() => fetchChartData({ url: "javascript:alert(1)" }, { fetch: answer(sales).fetch }))).toBe("invalid_spec");
  });

  it("stops reading at the size limit, whatever the host declares, and tells the host to stop sending", async () => {
    const declared = answer(sales, { length: DATA_FILE_LIMITS.maxBytes + 1 });
    expect(await codeOf(() => fetchChartData(file, { fetch: declared.fetch }))).toBe("input_too_large");
    expect(declared.read()).toBeLessThanOrEqual(1);
    const unlabelled = answer("a,b\n" + "1,2\n".repeat(2_000_000), { chunk: 65_536 });
    expect(await codeOf(() => fetchChartData(file, { fetch: unlabelled.fetch }))).toBe("input_too_large");
    // About 5 MB of 64 KB chunks, not the whole 8 MB.
    expect(unlabelled.read()).toBeLessThanOrEqual(Math.ceil(DATA_FILE_LIMITS.maxBytes / 65_536) + 2);
  });

  it("caps rows and columns with the reader's own errors", async () => {
    expect(await codeOf(() => fetchChartData(file, { fetch: answer("a\n" + "1\n".repeat(DATA_FILE_LIMITS.maxRows + 1)).fetch }))).toBe("too_many_rows");
    const wide = Array.from({ length: DATA_FILE_LIMITS.maxColumns + 1 }, (_, i) => `c${i}`).join(",");
    expect(await codeOf(() => fetchChartData(file, { fetch: answer(wide + "\n1\n").fetch }))).toBe("too_many_columns");
  });

  it("reads the content types a CSV file is served as, a generic type and none, and refuses others", async () => {
    const accepted = ["text/csv", "TEXT/CSV; charset=utf-8", "text/plain", "text/comma-separated-values", "text/tab-separated-values", "application/csv", "application/vnd.ms-excel", "application/octet-stream", undefined];
    for (const type of accepted) expect(await codeOf(() => fetchChartData(file, { fetch: answer(sales, { type }).fetch })), String(type)).toBeUndefined();
    const refused = ["text/html", "application/json", "image/svg+xml", "text/csv-schema", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"];
    for (const type of refused) expect(await codeOf(() => fetchChartData(file, { fetch: answer(sales, { type }).fetch })), type).toBe("data_unavailable");
  });

  const worstCases: { name: string; text: string; code?: string }[] = [
    { name: "only quotes", text: '"'.repeat(300_000) },
    { name: "only separators", text: ",".repeat(300_000), code: "too_many_columns" },
    { name: "escaped quotes in one cell", text: "a\n" + '""'.repeat(150_000) },
    { name: "many one-cell rows", text: "a\n".repeat(150_000), code: "too_many_rows" },
    { name: "an unclosed quote before many separators", text: `"${"a,".repeat(150_000)}`, code: "unclosed_quote" },
    { name: "an unclosed quote in the second cell", text: `x,"${"a".repeat(300_000)}`, code: "unclosed_quote" },
  ];
  for (const { name, text, code } of worstCases) {
    it(`answers ${name} within the time budget and with its own errors`, async () => {
      const read = () => codeOf(() => fetchChartData(file, { fetch: answer(text, { chunk: 16_384 }).fetch }));
      await read(); // warm-up
      const { ms, value } = await timeFastestAsync(read);
      if (code !== undefined) expect(value).toBe(code);
      else expect(value ?? "").not.toMatch(/^other:/);
      expect(ms).toBeLessThan(timeBudgetMs());
    });
  }

  it("passes an abort through", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    const fetcher = (async (_url: string, options?: RequestInit) => {
      if (options?.signal?.aborted) throw options.signal.reason;
      return new Response("a\n1\n");
    }) as unknown as typeof fetch;
    await expect(fetchChartData(file, { fetch: fetcher, signal: controller.signal })).rejects.toThrow("stop");
  });
});
