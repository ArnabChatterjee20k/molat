// Content the schema doesn't know: exporters leave it out (keeping the text they can) and never fail on it;
// the importer never makes any. See issue #259.
import { defaultSchema, findUnknownContent, validateDoc, type Block, type Doc, type Inline } from "@molat/engine";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { hiddenMarker, randomDocWithUnknown, seeded } from "../../../test-support/unknown-content.ts";
import { exportDocx, exportOdt, exportPptx, importDocx, importOdt } from "../src/index.ts";
import { parseXml, type XmlNode } from "../src/xml.ts";
import { buildDocx } from "./kit.ts";

/** Every XML part of a package, each checked to be well-formed, and the text of all of them. */
function readPackage(file: Uint8Array): { raw: string; text: string } {
  let raw = "";
  let text = "";
  for (const [name, bytes] of Object.entries(unzipSync(file))) {
    if (!/\.(xml|rels)$/.test(name)) continue;
    const xml = strFromU8(bytes);
    raw += xml;
    // Throws on anything that isn't well-formed, such as a type name written as an element or attribute name.
    const stack: XmlNode[] = [parseXml(xml)];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (typeof node === "string") text += node + " ";
      else for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
    }
  }
  return { raw, text };
}

function cases(): { seed: number; doc: Doc; shown: readonly string[] }[] {
  return Array.from({ length: propertyRuns() }, (_, seed) => {
    const { doc, shown } = randomDocWithUnknown(seeded(seed));
    // The generator only makes documents the engine loads.
    expect(validateDoc(doc, defaultSchema), `seed ${seed}`).toEqual({ ok: true });
    return { seed, doc, shown };
  });
}

function expectExported(seed: number, file: { raw: string; text: string }, shown: readonly string[]): void {
  const missing = shown.filter((marker) => !file.text.includes(marker));
  expect(missing, `seed ${seed}: text left out`).toEqual([]);
  expect(file.raw.includes(hiddenMarker), `seed ${seed}: an unknown attr or extra field was written`).toBe(false);
}

describe("unknown content and extra fields", () => {
  it("exportDocx writes the known content and the text of unknown content, and leaves out unknown attrs and extra", async () => {
    for (const { seed, doc, shown } of cases()) {
      expectExported(seed, readPackage(await exportDocx(doc)), shown);
    }
  });

  it("exportOdt writes the known content and the text of unknown content, and leaves out unknown attrs and extra", async () => {
    for (const { seed, doc, shown } of cases()) {
      expectExported(seed, readPackage(await exportOdt(doc)), shown);
    }
  });

  it("exportPptx writes the known content and the text of unknown content, and leaves out unknown attrs and extra", async () => {
    for (const { seed, doc, shown } of cases()) {
      expectExported(seed, readPackage(await exportPptx(doc)), shown);
    }
  });

  it("ticks a task checkbox for task items only, not for an unknown block's checked attr", async () => {
    const unknown: Block = { id: "u1", type: "callout", attrs: { checked: true }, content: [{ text: "other" }] };
    const input: Doc = { blocks: [{ id: "l1", type: "task_list", children: [unknown] }] };
    const docx = readPackage(await exportDocx(input));
    expect(docx.text).toContain("other");
    expect(docx.raw).toContain('<w14:checked w14:val="0"/>');
    expect(docx.raw).not.toContain('<w14:checked w14:val="1"/>');
    const pptx = readPackage(await exportPptx(input));
    expect(pptx.text).toContain("other");
    expect(pptx.raw).toContain('char="☐"');
    expect(pptx.raw).not.toContain("☑");
  });

  it("ticks a DOCX task checkbox only for a task_item, like PPTX and PDF", async () => {
    const item: Block = { id: "i1", type: "list_item", attrs: { checked: true }, children: [{ id: "p1", type: "paragraph", content: [{ text: "plain" }] }] };
    const docx = readPackage(await exportDocx({ blocks: [{ id: "l1", type: "task_list", children: [item] }] }));
    expect(docx.text).toContain("plain");
    expect(docx.raw).toContain('<w14:checked w14:val="0"/>');
    expect(docx.raw).not.toContain('<w14:checked w14:val="1"/>');
  });

  it("importDocx never makes extra fields or names the schema doesn't know, even from a file it exported", async () => {
    for (const { seed, doc } of cases()) {
      const imported = await importDocx(await exportDocx(doc));
      expect(validateDoc(imported, defaultSchema), `seed ${seed}`).toEqual({ ok: true });
      expect(findUnknownContent(imported, defaultSchema), `seed ${seed}`).toEqual([]);
      expect(nodesWithExtra(imported), `seed ${seed}`).toEqual([]);
    }
  });

  it("importOdt never makes extra fields or names the schema doesn't know, and keeps the text, even from a file it exported", async () => {
    for (const { seed, doc, shown } of cases()) {
      const imported = await importOdt(await exportOdt(doc));
      expect(validateDoc(imported, defaultSchema), `seed ${seed}`).toEqual({ ok: true });
      expect(findUnknownContent(imported, defaultSchema), `seed ${seed}`).toEqual([]);
      expect(nodesWithExtra(imported), `seed ${seed}`).toEqual([]);
      const written = JSON.stringify(imported);
      expect(shown.filter((marker) => !written.includes(marker)), `seed ${seed}: text lost`).toEqual([]);
    }
  });

  it("importDocx makes only known names from markup it doesn't read", async () => {
    const file = buildDocx({
      namespaces: `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:x="urn:example:unknown"`,
      body: `
        <w:p x:type="callout" x:extra="1"><w:pPr><w:pStyle w:val="callout"/></w:pPr><w:r x:mark="comment"><w:t>one</w:t></w:r></w:p>
        <w:customXml w:element="callout"><w:p><w:r><w:t>two</w:t></w:r></w:p></w:customXml>
        <w:sdt><w:sdtPr><w:tag w:val="callout"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>three</w:t></w:r></w:p></w:sdtContent></w:sdt>
        <x:block type="note"><w:p><w:r><w:t>four</w:t></w:r></w:p></x:block>
        <w:p><w:smartTag w:element="emoji"><w:r><w:t>five</w:t></w:r></w:smartTag><x:atom name="emoji"/></w:p>`,
    });
    const imported = await importDocx(file);
    expect(findUnknownContent(imported, defaultSchema)).toEqual([]);
    expect(nodesWithExtra(imported)).toEqual([]);
    expect(validateDoc(imported, defaultSchema)).toEqual({ ok: true });
  });
});

/** Ids (or types, for inlines and marks) of every node that carries `extra`. */
function nodesWithExtra(doc: Doc): string[] {
  const out: string[] = [];
  const inline = (item: Inline, blockId: string) => {
    if ("extra" in item) out.push(`${blockId}/${"type" in item ? item.type : "text"}`);
    for (const mark of item.marks ?? []) if ("extra" in mark) out.push(`${blockId}/${mark.type}`);
  };
  const stack: Block[] = [...doc.blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if ("extra" in block) out.push(block.id);
    for (const item of block.content ?? []) inline(item, block.id);
    stack.push(...(block.children ?? []));
  }
  return out;
}
