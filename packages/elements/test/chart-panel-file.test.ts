// @vitest-environment happy-dom
import { chartBlock, MAX_INLINE_CSV_LENGTH } from "@molat/charts";
import { createEditor } from "@molat/engine";
import type { Attrs, Block, Editor } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MolatChartPanel } from "../src/index.ts";
import "../src/index.ts";
import { cleanup, settle } from "./dom.ts";

const user = { kind: "user", id: "local" } as const;
const spec = { version: 1, type: "column", x: "Region", y: ["Sales"], title: "Sales" };
const small = "Region,Sales\nNorth,10\nSouth,20\n";
const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const chart = (attrs: Attrs): Block => ({ id: "c", type: "chart", attrs });
const bigCsv = (): string => `Region,Sales\n${Array.from({ length: 12_000 }, (_, i) => `Region number ${i},${i}`).join("\n")}\n`;

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

interface Uploader {
  upload: ReturnType<typeof vi.fn>;
  remove?: ReturnType<typeof vi.fn>;
}

async function setup(attrs: Attrs, uploader: Uploader | null) {
  const editor: Editor = createEditor({ blocks: [chartBlock], doc: { blocks: [paragraph("p", "x"), chart(attrs)] }, actor: user });
  const root = document.createElement("div");
  root.innerHTML = `<div id="surface"></div><molat-chart-panel surface="surface"></molat-chart-panel>`;
  document.body.append(root);
  const panel = root.querySelector("molat-chart-panel") as MolatChartPanel;
  panel.controller = editor;
  if (uploader) panel.assets = uploader as never;
  panel.documentId = "doc-1";
  await settle();
  return { editor, panel };
}

const content = () => document.querySelector<HTMLElement>(".molat-chart-panel-content")!;
const attachButton = () => content().querySelector<HTMLButtonElement>('[data-action="attach"]')!;
const fileInput = () => content().querySelector<HTMLInputElement>(".molat-chart-file-input")!;
const csvField = () => content().querySelector<HTMLTextAreaElement>("textarea")!;
const errorLine = () => content().querySelector<HTMLElement>(".molat-chart-error")!;
const applyButton = () => content().querySelector<HTMLButtonElement>('[data-action="apply"]')!;
const submit = () => content().querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
const attrsOf = (editor: Editor) => editor.doc.blocks[1]!.attrs as Record<string, unknown>;
const wait = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
async function choose(file: File): Promise<void> {
  Object.defineProperty(fileInput(), "files", { value: [file], configurable: true });
  fileInput().dispatchEvent(new Event("change", { bubbles: true }));
  await wait();
}
const detachButton = () => content().querySelector<HTMLButtonElement>('[data-action="detach"]')!;
const csvResponse = (text: string): Response => new Response(text, { status: 200, headers: { "content-type": "text/csv" } });

describe("<molat-chart-panel> attaching a data file", () => {
  it("offers Attach a file only when there is somewhere to upload to", async () => {
    const without = await setup({ spec, csv: small }, null);
    expect(without.panel.edit("c")).toBe(true);
    await settle();
    expect(attachButton().hidden).toBe(true);
    cleanup();
    const uploader = { upload: vi.fn() };
    const withStore = await setup({ spec, csv: small }, uploader);
    withStore.panel.edit("c");
    await settle();
    expect(attachButton().hidden).toBe(false);
  });

  it("puts a file that fits in the block into the CSV box, without uploading it", async () => {
    const uploader = { upload: vi.fn() };
    const { panel, editor } = await setup({ spec, csv: "A,B\n1,2\n" }, uploader);
    panel.edit("c");
    await settle();
    await choose(new File([small], "sales.csv", { type: "text/csv" }));
    expect(uploader.upload).not.toHaveBeenCalled();
    expect(csvField().value).toBe(small);
    submit();
    expect(attrsOf(editor).csv).toBe(small);
    expect(attrsOf(editor).file).toBeUndefined();
  });

  it("uploads a file over the inline cap, reads it for the settings, and Apply stores its address", async () => {
    const text = bigCsv();
    expect(text.length).toBeGreaterThan(MAX_INLINE_CSV_LENGTH);
    const uploader = { upload: vi.fn(async () => ({ url: "https://files.example/big.csv" })) };
    const fetcher = vi.fn(async () => csvResponse(text));
    vi.stubGlobal("fetch", fetcher);
    const { panel, editor } = await setup({ spec, csv: small }, uploader);
    panel.edit("c");
    await settle();
    await choose(new File([text], "big.csv", { type: "text/csv" }));
    expect(uploader.upload).toHaveBeenCalledTimes(1);
    expect((uploader.upload.mock.calls[0] as unknown[])[1]).toEqual({ documentId: "doc-1", name: "big.csv" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(csvField().hidden).toBe(true);
    expect(content().querySelector(".molat-chart-file-name")?.textContent).toBe("big.csv");
    expect(errorLine().hidden).toBe(true);
    expect(applyButton().disabled).toBe(false);
    submit();
    expect(attrsOf(editor).file).toEqual({ url: "https://files.example/big.csv", name: "big.csv" });
    expect(attrsOf(editor).csv).toBe("");
  });

  it("refuses an address from the server that is not http or https, and a file over the size cap", async () => {
    const big = new File(["x"], "huge.csv");
    Object.defineProperty(big, "size", { value: 6_000_000 });
    const uploader = { upload: vi.fn(async () => ({ url: "javascript:alert(1)" })) };
    const { panel, editor } = await setup({ spec, csv: small }, uploader);
    panel.edit("c");
    await settle();
    await choose(big);
    expect(uploader.upload).not.toHaveBeenCalled();
    expect(errorLine().textContent).toContain("over 5 MB");
    await choose(new File([bigCsv()], "big.csv"));
    expect(uploader.upload).toHaveBeenCalledTimes(1);
    expect(errorLine().textContent).toContain("can't be used");
    expect(csvField().hidden).toBe(false);
    submit();
    expect(attrsOf(editor).file).toBeUndefined();
  });

  it("shows why an attached file can't be read and keeps Apply off", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 500 })));
    const { panel } = await setup({ spec, csv: "", file: { url: "https://files.example/gone.csv" } }, null);
    panel.edit("c");
    await settle();
    await wait();
    expect(errorLine().hidden).toBe(false);
    expect(applyButton().disabled).toBe(true);
  });

  it("editing only the style of a file chart sends no file and no data, and Remove file hands the chart back to the CSV box", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => csvResponse(small)));
    const file = { url: "https://files.example/s.csv", name: "s.csv" };
    const { panel, editor } = await setup({ spec, csv: "", file }, null);
    panel.edit("c");
    await settle();
    await wait();
    const title = content().querySelector<HTMLInputElement>('[data-field="title"]')!;
    title.value = "New title";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    submit();
    expect(attrsOf(editor).file).toEqual(file);
    expect(attrsOf(editor).csv).toBe("");
    expect((attrsOf(editor).spec as { title: string }).title).toBe("New title");

    panel.edit("c");
    await settle();
    await wait();
    content().querySelector<HTMLButtonElement>('[data-action="detach"]')!.click();
    expect(csvField().hidden).toBe(false);
    csvField().value = small;
    csvField().dispatchEvent(new Event("input", { bubbles: true }));
    submit();
    expect(attrsOf(editor).file).toBeUndefined();
    expect(attrsOf(editor).csv).toBe(small);
  });

  it("moves focus from Attach a file to Remove file once the file is attached, and from there to the CSV box", async () => {
    let finish!: (stored: { url: string }) => void;
    const uploader = { upload: vi.fn(() => new Promise<{ url: string }>((resolve) => (finish = resolve))) };
    vi.stubGlobal("fetch", vi.fn(async () => csvResponse(small)));
    const { panel } = await setup({ spec, csv: small }, uploader);
    panel.edit("c");
    await settle();
    attachButton().focus();
    await choose(new File([bigCsv()], "big.csv", { type: "text/csv" }));
    // Uploading: the button keeps the focus and opens no second file dialog.
    expect(attachButton().disabled).toBe(false);
    expect(document.activeElement).toBe(attachButton());
    const picks = vi.spyOn(fileInput(), "click");
    attachButton().click();
    expect(picks).not.toHaveBeenCalled();
    finish({ url: "https://files.example/big.csv" });
    await wait();
    expect(attachButton().hidden).toBe(true);
    expect(document.activeElement).toBe(detachButton());
    detachButton().click();
    expect(csvField().hidden).toBe(false);
    expect(document.activeElement).toBe(csvField());
    expect(panel.isEditing).toBe(true);
  });

  it("leaves focus where the person moved it during the upload, and on Attach a file when the upload fails", async () => {
    const settles: { resolve: (stored: { url: string }) => void; reject: (error: Error) => void }[] = [];
    const uploader = { upload: vi.fn(() => new Promise<{ url: string }>((resolve, reject) => settles.push({ resolve, reject }))) };
    vi.stubGlobal("fetch", vi.fn(async () => csvResponse(small)));
    const { panel } = await setup({ spec, csv: small }, uploader);
    panel.edit("c");
    await settle();
    attachButton().focus();
    await choose(new File([bigCsv()], "big.csv"));
    settles[0]!.reject(new Error("offline"));
    await wait();
    expect(errorLine().textContent).toContain("Try again");
    expect(document.activeElement).toBe(attachButton());
    await choose(new File([bigCsv()], "big.csv"));
    const cancel = content().querySelector<HTMLButtonElement>('[data-action="cancel"]')!;
    cancel.focus();
    settles[1]!.resolve({ url: "https://files.example/big.csv" });
    await wait();
    expect(detachButton().closest<HTMLElement>(".molat-chart-file")!.hidden).toBe(false);
    expect(document.activeElement).toBe(cancel);
  });
});

describe("<molat-chart-panel> dropping an uploaded file", () => {
  const url = "https://files.example/big.csv";
  const bigFile = () => new File([bigCsv()], "big.csv");
  const cancelButton = () => content().querySelector<HTMLButtonElement>('[data-action="cancel"]')!;
  async function open(uploader: Uploader) {
    vi.stubGlobal("fetch", vi.fn(async () => csvResponse(bigCsv())));
    const made = await setup({ spec, csv: small }, uploader);
    made.panel.edit("c");
    await settle();
    return made;
  }
  const storeOf = (upload = vi.fn(async () => ({ url }))) => ({ upload, remove: vi.fn(async () => {}) });

  it("removes it from the store on Cancel, on Remove file, and when the panel closes with its chart", async () => {
    const drops: ((made: Awaited<ReturnType<typeof open>>) => void)[] = [
      () => cancelButton().click(),
      () => detachButton().click(),
      ({ editor }) => void editor.apply({ ops: [{ type: "remove_block", blockId: "c" }], actor: user }),
      ({ panel }) => panel.remove(),
    ];
    for (const drop of drops) {
      const store = storeOf();
      const made = await open(store);
      await choose(bigFile());
      expect(store.remove).not.toHaveBeenCalled();
      drop(made);
      await wait();
      expect(store.remove.mock.calls).toEqual([[url, { documentId: "doc-1" }]]);
      made.panel.remove();
      await wait();
      expect(store.remove).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it("closes and removes it when the panel gets another controller, so Apply can't store its address", async () => {
    const store = storeOf();
    const { panel, editor } = await open(store);
    await choose(bigFile());
    panel.controller = null;
    panel.controller = editor;
    await wait();
    expect(store.remove).toHaveBeenCalledTimes(1);
    submit();
    expect(attrsOf(editor).file).toBeUndefined();
    expect(attrsOf(editor).csv).toBe(small);
    panel.edit("c");
    await wait();
    expect(csvField().value).toBe(small);
  });

  it("removes the first of two files attached one after the other", async () => {
    let count = 0;
    const store = storeOf(vi.fn(async () => ({ url: `${url}?${++count}` })));
    await open(store);
    await choose(bigFile());
    await choose(bigFile());
    expect(store.remove.mock.calls).toEqual([[`${url}?1`, { documentId: "doc-1" }]]);
    cancelButton().click();
    await wait();
    expect(store.remove).toHaveBeenCalledTimes(2);
  });

  it("keeps it once Apply put it in the document, also after Remove file and Apply", async () => {
    const store = storeOf();
    const { panel, editor } = await open(store);
    await choose(bigFile());
    submit();
    await wait();
    expect(attrsOf(editor).file).toEqual({ url, name: "big.csv" });
    panel.edit("c");
    await wait();
    detachButton().click();
    csvField().value = small;
    csvField().dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    submit();
    await wait();
    expect(attrsOf(editor).file).toBeUndefined();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("removes a file whose upload finishes after the panel closed, and doesn't attach it when the same chart is open again", async () => {
    let finish!: (value: { url: string }) => void;
    const store = storeOf(vi.fn(() => new Promise<{ url: string }>((resolve) => (finish = resolve))));
    const { panel } = await open(store);
    await choose(bigFile());
    cancelButton().click();
    await wait();
    panel.edit("c");
    await wait();
    finish({ url });
    await wait();
    expect(store.remove.mock.calls).toEqual([[url, { documentId: "doc-1" }]]);
    expect(csvField().hidden).toBe(false);
    expect(csvField().value).toBe(small);
  });

  it("does without a store that can't remove, and ignores a removal that fails", async () => {
    await open({ upload: vi.fn(async () => ({ url })) });
    await choose(bigFile());
    cancelButton().click();
    await wait();
    cleanup();
    const store = { ...storeOf(), remove: vi.fn(async () => Promise.reject(new Error("no"))) };
    await open(store);
    await choose(bigFile());
    cancelButton().click();
    await wait();
    expect(store.remove).toHaveBeenCalledTimes(1);
  });
});
