import { describe, expect, it } from "vitest";
import { defaultSchema, validateDoc, type Block, type Doc } from "@molat/engine";
import { exportOdt, importOdt } from "../src/index.ts";
import { bold, codeBlock, doc, h, highlight, image, italic, li, link, ol, p, pngDataUrl, quote, task, tasks, text, ul, withoutIds } from "./kit.ts";
import { sampleDoc } from "./sample.ts";

const roundTrip = async (input: Doc) => importOdt(await exportOdt(input));
const expectKept = async (input: Doc) => {
  const back = await roundTrip(input);
  expect(withoutIds(back)).toEqual(withoutIds(input));
  expect(validateDoc(back, defaultSchema)).toEqual({ ok: true });
};
const ordered = (start: number, ...items: Block[]): Block => ({ ...ol(...items), attrs: { start } });

interface Cell {
  readonly column: number;
  readonly blocks: Block[];
  readonly colspan?: number;
  readonly rowspan?: number;
}
let counter = 0;
const nextId = () => `t${++counter}`;
type Column = { readonly width: number | null; readonly header: boolean; readonly align: string | null };
function table(columns: Column[], rows: { header?: boolean; cells: Cell[] }[], caption?: string): Block {
  const columnBlocks = columns.map((attrs): Block => ({ id: nextId(), type: "table_column", attrs: { ...attrs } }));
  return {
    id: nextId(),
    type: "table",
    children: [
      ...(caption ? [{ id: nextId(), type: "table_caption", content: [{ text: caption }] }] : []),
      ...columnBlocks,
      ...rows.map((row): Block => ({
        id: nextId(),
        type: "table_row",
        attrs: { header: row.header === true },
        children: row.cells.map((cell) => ({ id: nextId(), type: "table_cell", attrs: { column: columnBlocks[cell.column]!.id, colspan: cell.colspan ?? 1, rowspan: cell.rowspan ?? 1 }, children: cell.blocks })),
      })),
    ],
  };
}
const cell = (column: number, value: string, spans: { colspan?: number; rowspan?: number } = {}): Cell => ({ column, blocks: [p(text(value))], ...spans });
const column = (width: number, more: Partial<Column> = {}): Column => ({ width, header: false, align: null, ...more });
const smallTable = (value: string) => table([column(120)], [{ cells: [cell(0, value)] }]);

describe("ODT round trip (doc → odt → doc)", () => {
  it("keeps every supported block, mark and atom; a named highlight color comes back as its hex color", async () => {
    const back = await roundTrip(sampleDoc);
    const expected = JSON.parse(JSON.stringify(withoutIds(sampleDoc)).replace('"color":"green"', '"color":"#008000"'));
    expect(withoutIds(back)).toEqual(expected);
  });

  it("is stable: exporting the imported document gives the same bytes", async () => {
    const first = await exportOdt(sampleDoc);
    expect(await exportOdt(await importOdt(first))).toEqual(first);
  });

  it("keeps neighbouring lists and code blocks apart", async () => {
    await expectKept(doc(ul(li(p(text("a")))), ul(li(p(text("b")))), codeBlock("one", "js"), codeBlock("two", "js"), codeBlock("three")));
  });

  it("keeps empty blocks", async () => {
    await expectKept(doc(p(), ul(li(p())), codeBlock(""), tasks(task(false, p()), task(true, p())), quote(p()), h(2)));
    expect(withoutIds(await roundTrip(doc()))).toEqual([{ type: "paragraph", content: [] }]);
  });

  it("keeps items that hold several blocks", async () => {
    await expectKept(doc(ol(li(h(2, text("Item heading")), ul(li(p(text("inner")))), p(text("after inner")))), p(text("outside"))));
    await expectKept(doc(ul(li(codeBlock("x = 1", "py"), p(text("explained")), quote(p(text("said"))), image(pngDataUrl, "dot", 20, 20)))));
    await expectKept(doc(quote(quote(ol(li(p(text("deep")), p(text("continued")))), p(text("after"))))));
    await expectKept(doc(tasks(task(true, codeBlock("done()", "js")), task(false, h(3, text("Later"))))));
  });

  it("keeps where a numbered list starts", async () => {
    await expectKept(doc(ordered(5, li(p(text("five"))), li(p(text("six")))), p(text("between")), ordered(0, li(p(text("zero"))))));
  });

  it("keeps a table inside a list item, and the numbers after it", async () => {
    await expectKept(doc(ol(li(p(text("one"))), li(p(text("two")), smallTable("in two"), p(text("still two"))), li(p(text("three"))))));
    await expectKept(doc(ordered(4, li(p(text("four")), smallTable("in four")), li(p(text("five")))), p(text("after"))));
    await expectKept(doc(ul(li(p(text("outer")), ul(li(p(text("inner")), smallTable("deep"), p(text("inner again"))), li(p(text("second inner")))), p(text("outer again"))), li(p(text("last"))))));
  });

  it("keeps a table that ends the last item of a list, at any level", async () => {
    await expectKept(doc(ul(li(p(text("a"))), li(p(text("b")), smallTable("x"))), p(text("after"))));
    await expectKept(doc(ol(li(p(text("a")), ul(li(p(text("b")), smallTable("x")))), li(p(text("c")))), p(text("after"))));
    await expectKept(doc(ol(li(p(text("a")), ul(li(p(text("b")), smallTable("x"))))), smallTable("outside")));
  });

  it("keeps the tables of two lists in one item", async () => {
    await expectKept(doc(ul(li(p(text("top")), ul(li(p(text("a")), smallTable("x"))), ol(li(p(text("b")), smallTable("y")), li(p(text("b2"))))))));
  });

  it("keeps the alignment of a column with code, a list or an empty cell in it", async () => {
    const rows = [[p(text("a"))], [codeBlock("b", "ts")], [ul(li(p(text("c"))))], [p()]].map((blocks) => ({ cells: [{ column: 0, blocks }] }));
    await expectKept(doc(table([column(120, { align: "right" })], rows)));
  });

  it("keeps a table's caption, header rows and columns, widths, alignment and merged cells", async () => {
    await expectKept(
      doc(
        table(
          [column(150, { header: true }), column(100, { align: "right" }), column(200, { align: "center" })],
          [
            { header: true, cells: [cell(0, "Region"), cell(1, "Units"), cell(2, "Note")] },
            { cells: [cell(0, "North", { rowspan: 2 }), cell(1, "12"), cell(2, "first")] },
            { cells: [cell(1, "13"), cell(2, "second")] },
            { cells: [cell(0, "All"), cell(1, "wide", { colspan: 2 })] },
          ],
          "Sales by region",
        ),
        p(text("after")),
      ),
    );
  });

  it("keeps lists, code and tables inside cells", async () => {
    await expectKept(doc(table([column(300)], [{ cells: [{ column: 0, blocks: [ul(li(p(text("a")))), codeBlock("b", "ts"), quote(p(text("c"))), smallTable("d"), p()] }] }])));
  });

  it("keeps spaces and tabs wherever they are", async () => {
    await expectKept(doc(p(text("  two before, two  between, two after  ")), p(text(" ")), p(text("a ", bold), text(" b", italic)), p(text("\t tab \t")), p(text("end ", bold), text("start")), codeBlock("  if (x)\n\n    y  \n")));
    await expectKept(doc(tasks(task(true, p(text("  two spaces"))), task(false, p(text(" one"))))));
  });

  it("keeps a new line in a text as a line break, and drops what XML can't hold", async () => {
    const back = await roundTrip(doc(p(text("one\r\ntwo")), p(text("a < b & \"c\" \u0001\ud800\u{1F600}"))));
    expect(withoutIds(back)).toEqual([
      { type: "paragraph", content: [{ text: "one" }, { type: "hard_break" }, { text: "two" }] },
      { type: "paragraph", content: [{ text: "a < b & \"c\" \u{1F600}" }] },
    ]);
  });

  it("keeps links into the document pointing at the same blocks", async () => {
    const target = h(2, text("Target"));
    const item = li(p(text("an item")));
    const back = await roundTrip(doc(p(text("to heading", link(`#${target.id}`)), text(" and "), text("to item", link(`#${item.id}`)), text(" and "), text("nowhere", link("#gone"))), target, ul(item)));
    const hrefs = back.blocks[0]!.content!.flatMap((inline) => inline.marks ?? []).map((mark) => mark.attrs!.href);
    expect(hrefs).toEqual([`#${back.blocks[1]!.id}`, `#${back.blocks[2]!.children![0]!.children![0]!.id}`, "#gone"]);
  });

  it("writes a highlight in any form as a hex color", async () => {
    const back = await roundTrip(doc(p(text("a", highlight("#FC0")), text("b", highlight("#11223344")), text("c", highlight("DarkBlue")), text("d", highlight("oklch(1 0 0)")))));
    expect(back.blocks[0]!.content!.map((inline) => inline.marks![0]!.attrs!.color)).toEqual(["#ffcc00", "#112233", "#00008b", null]);
  });

  it("gives every block an id from createId, once", async () => {
    let n = 0;
    const back = await importOdt(await exportOdt(sampleDoc), { createId: () => `id${++n}` });
    const ids: string[] = [];
    const visit = (blocks: readonly Block[]) => blocks.forEach((block) => (ids.push(block.id), visit(block.children ?? [])));
    visit(back.blocks);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => /^id\d+$/.test(id))).toBe(true);
  });
});
