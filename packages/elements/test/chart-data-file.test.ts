// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { MolatChart } from "../src/index.ts";

const spec = { version: 1, type: "column", x: "Region", y: ["Sales"] };
const file = { url: "https://files.example/sales.csv", name: "sales.csv" };
const csvText = "Region,Sales\nNorth,10\nSouth,20\n";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const csvResponse = (text = csvText): Response => new Response(text, { status: 200, headers: { "content-type": "text/csv" } });
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
function chartElement(attrs: Record<string, unknown>): MolatChart {
  const element = document.createElement("molat-chart") as MolatChart;
  document.body.append(element);
  element.attrs = attrs as never;
  return element;
}

describe("<molat-chart> with an attached data file", () => {
  it("shows a loading note, then draws the fetched data", async () => {
    const fetcher = vi.fn(async () => csvResponse());
    vi.stubGlobal("fetch", fetcher);
    const root = chartElement({ spec, csv: "", file }).shadowRoot!;
    expect(root.querySelector(".message")?.textContent).toContain("Loading");
    expect(root.querySelector(".message")?.getAttribute("role")).toBeNull();
    await settle();
    expect(root.querySelector("svg")).not.toBeNull();
    expect(root.querySelector(".data")?.textContent).toContain("North");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const init = (fetcher.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.credentials).toBe("omit");
  });

  it("says why when the file can't be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
    const root = chartElement({ spec, csv: "", file }).shadowRoot!;
    await settle();
    const message = root.querySelector(".message");
    expect(message?.textContent).toContain("This chart can't be drawn");
    expect(message?.getAttribute("role")).toBe("alert");
  });

  it("does not fetch for an address that is not http or https, and does not fetch again for the same file", async () => {
    const fetcher = vi.fn(async () => csvResponse());
    vi.stubGlobal("fetch", fetcher);
    const bad = chartElement({ spec, csv: "Region,Sales\nA,1", file: { url: "javascript:alert(1)" } });
    await settle();
    expect(fetcher).not.toHaveBeenCalled();
    expect(bad.shadowRoot!.querySelector("svg")).not.toBeNull();
    const good = chartElement({ spec, csv: "", file });
    await settle();
    good.attrs = { spec: { ...spec, title: "T" }, csv: "", file };
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("stops a fetch that is still going when the element is removed, and starts it again when it is put back", async () => {
    let signal: AbortSignal | undefined;
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal("fetch", fetcher);
    const element = chartElement({ spec, csv: "", file });
    element.remove();
    expect(signal?.aborted).toBe(true);
    document.body.append(element);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("ignores an answer that arrives after the file was replaced", async () => {
    const resolvers: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => resolvers.push(resolve))));
    const element = chartElement({ spec, csv: "", file });
    element.attrs = { spec, csv: "Region,Sales\nWest,5\n" };
    resolvers[0]!(csvResponse());
    await settle();
    expect(element.shadowRoot!.querySelector(".data")?.textContent).toContain("West");
    expect(element.shadowRoot!.querySelector(".data")?.textContent).not.toContain("North");
  });
});
