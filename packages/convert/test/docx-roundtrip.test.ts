import { describe, expect, it } from "vitest";
import { exportDocx, importDocx } from "../src/index.ts";
import { codeBlock, doc, h, li, ol, p, quote, task, tasks, text, ul, withoutIds } from "./kit.ts";
import { sampleDoc } from "./sample.ts";

describe("DOCX round trip (doc → docx → doc)", () => {
  it("keeps every supported block, mark and atom", async () => {
    const back = await importDocx(await exportDocx(sampleDoc));
    expect(withoutIds(back)).toEqual(withoutIds(sampleDoc));
  });

  it("is stable: exporting the imported document gives the same bytes", async () => {
    const first = await exportDocx(sampleDoc);
    const second = await exportDocx(await importDocx(first));
    expect(second).toEqual(first);
  });

  it("keeps two adjacent lists of the same kind apart", async () => {
    const input = doc(ul(li(p(text("a")))), ul(li(p(text("b")))));
    expect(withoutIds(await importDocx(await exportDocx(input)))).toEqual(withoutIds(input));
  });

  it("keeps two adjacent code blocks apart", async () => {
    const input = doc(codeBlock("one", "js"), codeBlock("two", "py"));
    expect(withoutIds(await importDocx(await exportDocx(input)))).toEqual(withoutIds(input));
  });

  it("keeps empty blocks: empty doc, empty item, empty code block, empty task", async () => {
    const input = doc(p(), ul(li(p())), codeBlock(""), tasks(task(false, p())), quote(p()));
    expect(withoutIds(await importDocx(await exportDocx(input)))).toEqual(withoutIds(input));
    expect(withoutIds(await importDocx(await exportDocx(doc())))).toEqual([{ type: "paragraph", content: [] }]);
  });

  it("keeps a list item continued after its nested list, and headings inside items", async () => {
    const input = doc(ol(li(h(2, text("Item heading")), ul(li(p(text("inner")))), p(text("after inner")))), p(text("outside")));
    expect(withoutIds(await importDocx(await exportDocx(input)))).toEqual(withoutIds(input));
  });

  it("keeps a code block that starts a list item as a code block", async () => {
    const input = doc(ul(li(p())), ol(li(codeBlock("x = 1", "py"), p(text("explained")))));
    const back = withoutIds(await importDocx(await exportDocx(input))) as { children: { children: { type: string }[] }[] }[];
    expect(back[1]!.children[0]!.children.map((block) => block.type)).toEqual(["paragraph", "code_block", "paragraph"]);
  });

  it("keeps leading spaces in task item text", async () => {
    const input = doc(tasks(task(true, p(text("  two spaces"))), task(false, p(text(" one")))));
    expect(withoutIds(await importDocx(await exportDocx(input)))).toEqual(withoutIds(input));
  });

  it("keeps lists nested in quotes nested in quotes", async () => {
    const input = doc(quote(quote(ol(li(p(text("deep")), p(text("continued")))), p(text("after")))));
    expect(withoutIds(await importDocx(await exportDocx(input)))).toEqual(withoutIds(input));
  });

  it("keeps text XML cannot hold out, and escapes the rest", async () => {
    const input = doc(p(text("a < b & c > d \"quoted\" 'single' \u0001bell \u{1F600}")));
    const back = await importDocx(await exportDocx(input));
    expect(withoutIds(back)).toEqual([{ type: "paragraph", content: [{ text: "a < b & c > d \"quoted\" 'single' bell \u{1F600}" }] }]);
  });

  it("gives every block a unique id from createId", async () => {
    let n = 0;
    const back = await importDocx(await exportDocx(sampleDoc), { createId: () => `id${++n}` });
    const ids: string[] = [];
    const walk = (blocks: typeof back.blocks) => {
      for (const block of blocks) {
        ids.push(block.id);
        if (block.children) walk(block.children);
      }
    };
    walk(back.blocks);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe("id1");
  });
});
