// A line typed at the top of a list takes the list's id away from its first line, and the list is found by its items.
import { defaultSchemaSpec, type Block, type Doc } from "@molat/engine";
import { toMarkdown } from "@molat/format";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { withListsByItems } from "../src/lists-by-items.ts";
import { readMarkdownFile } from "../src/markdown-file.ts";
import { mergeIntoFile } from "../src/merge-file.ts";
import { idsWrittenTwice } from "../src/repeated-blocks.ts";

const options = { schema: defaultSchemaSpec, maxLength: 8 * 1024 * 1024, maxWork: 100_000_000 };

/** A line of a list: its text, and the id comment it has in the file, if any. No two lines of a file have the same text. */
interface Line {
  readonly text: string;
  readonly comment?: string;
}
type Lists = readonly (readonly Line[])[];

const typed = (text: string): Line => ({ text });
type Form = "list" | "quote";
/** The lists, with a paragraph before each that keeps them apart. As quotes, each line is a paragraph of the quote. */
const fileOf = (lists: Lists, form: Form = "list"): string => {
  const [sign, between] = form === "list" ? ["-", ""] : [">", ">\n"];
  return `Log <!-- b:title -->\n${lists.map((list, at) => `\nList ${at}: <!-- b:head${at} -->\n\n${list.map(({ text, comment }) => `${sign} ${text}${comment ? ` ${comment}` : ""}\n`).join(between)}`).join("")}`;
};
/** The lists after an editor saved the file: every line has its comment. */
const saved = (lists: Lists, form: Form = "list"): Lists => {
  const written = toMarkdown(readMarkdownFile(fileOf(lists, form), options).doc, { ids: true });
  const comments = new Map([...written.matchAll(/^[->] (.*?) (<!-- b:\S+ -->)$/gm)].map(([, text, comment]) => [text!, comment!]));
  return lists.map((list) => list.map(({ text }) => ({ text, comment: comments.get(text)! })));
};
const textOf = (item: Block): string => ((item.children?.[0] ?? item).content![0] as { text: string }).text;

/** Saves an edit of the items of the lists over a file that was `before` and is `after` now: the lists as texts, or "conflict". */
function save(before: Lists, after: Lists, edit: (items: readonly Block[]) => readonly Block[], form: Form = "list"): string[][] | "conflict" {
  const listType = form === "list" ? "bullet_list" : "blockquote";
  const doc = readMarkdownFile(fileOf(before, form), options).doc;
  const ours = doc.blocks.flatMap((block): Block[] => {
    if (block.type !== listType) return [block];
    const children = edit(block.children!);
    return children.length > 0 ? [{ ...block, children }] : [];
  });
  const merged = mergeIntoFile(fileOf(before, form), { blocks: ours }, fileOf(after, form), options);
  if (!merged || merged.conflicts.length > 0) return "conflict";
  return merged.doc.blocks.filter(({ type }) => type === listType).map(({ children }) => children!.map(textOf));
}

const reworded = (item: Block): Block => (item.children ? { ...item, children: item.children.map(reworded) } : { ...item, content: [{ text: "Edited" }] });
/** An item like this one, with other text. */
const added = (item: Block): Block => ({ ...item, id: "added", ...(item.children ? { children: [{ id: "addedp", type: "paragraph", content: [{ text: "Added" }] }] } : { content: [{ text: "Added" }] }) });
const edits = {
  reword: (text: string) => (items: readonly Block[]): Block[] => items.map((item) => (textOf(item) === text ? reworded(item) : item)),
  delete: (text: string) => (items: readonly Block[]): Block[] => items.filter((item) => textOf(item) !== text),
  "add after": (text: string) => (items: readonly Block[]): Block[] => items.flatMap((item) => (textOf(item) === text ? [item, added(item)] : [item])),
};
type Edit = keyof typeof edits;
/** What a list's texts are after the edit. */
const edited = (texts: readonly string[], edit: Edit, on: string): string[] => texts.flatMap((text) => (text !== on ? [text] : edit === "reword" ? ["Edited"] : edit === "delete" ? [] : [text, "Added"]));

const abc = saved([["a", "b", "c"].map(typed)]);
const withTop = (lists: Lists, at: number, ...texts: string[]): Lists => lists.map((list, index) => (index === at ? [...texts.map(typed), ...list] : list));

describe("a line typed at the top of a list in the file", () => {
  test.each<Edit>(["reword", "delete", "add after"])("merges with an edit in that list: %s", (edit) => {
    for (const on of ["a", "b", "c"]) {
      const expected = [["New", ...edited(["a", "b", "c"], edit, on)]];
      expect(save(abc, withTop(abc, 0, "New"), edits[edit](on))).toEqual(expected);
      // Also when another editor saved the file since, or when a line was typed at the top before the document was loaded.
      expect(save(abc, saved(withTop(abc, 0, "New")), edits[edit](on))).toEqual(expected);
      expect(save(withTop(abc, 0, "New"), withTop(abc, 0, "Newer", "New"), edits[edit](on))).toEqual([["Newer", ...expected[0]!]]);
    }
  });

  test("the list keeps its id, and its first line has it", () => {
    const base = fileOf(abc);
    const { doc } = readMarkdownFile(base, options);
    const merged = mergeIntoFile(base, { blocks: [...doc.blocks, { id: "end", type: "paragraph", content: [{ text: "End" }] }] }, fileOf(withTop(abc, 0, "New")), options)!;
    const list = merged.doc.blocks.find(({ type }) => type === "bullet_list")!;
    expect(list.id).toBe(doc.blocks.find(({ type }) => type === "bullet_list")!.id);
    expect(toMarkdown(merged.doc, { ids: true })).toContain(`- New <!-- b:${list.id}/`);
  });

  test("merges in a list under an item, and in a task list", () => {
    const base = "- Trip <!-- b:l/i/p -->\n  - Bus <!-- b:m/j/q -->\n  - Train <!-- b:k/r -->\n\n# Shop <!-- b:h -->\n\n- [ ] milk <!-- b:t/u/v -->\n- [ ] eggs <!-- b:w/x -->\n";
    const theirs = base.replace("  - Bus", "  - Walk\n  - Bus").replace("- [ ] milk", "- [ ] tea\n- [ ] milk");
    const reword = (blocks: readonly Block[]): Block[] => blocks.map((block) => ({ ...block, ...(block.id === "r" || block.id === "x" ? { content: [{ text: "Edited" }] } : {}), ...(block.children ? { children: reword(block.children) } : {}) }));
    const merged = mergeIntoFile(base, { blocks: reword(readMarkdownFile(base, options).doc.blocks) }, theirs, options)!;
    expect(merged.conflicts).toEqual([]);
    expect(toMarkdown(merged.doc)).toBe("- Trip\n  - Walk\n  - Bus\n  - Edited\n\n# Shop\n\n- [ ] tea\n- [ ] milk\n- [ ] Edited\n");
  });

  test("merges in a quote, which keeps its id, and in a callout", () => {
    const base = "> a <!-- b:q/a -->\n>\n> b <!-- b:b -->\n\n<!-- b:c -->\n> [!NOTE]\n> d <!-- b:d -->\n>\n> e <!-- b:e -->\n";
    const theirs = base.replace("> a", "> New\n>\n> a").replace("> d", "> New\n>\n> d");
    const ours = readMarkdownFile(base, options).doc.blocks.map((block) => ({ ...block, children: [block.children![0]!, reworded(block.children![1]!)] }));
    const merged = mergeIntoFile(base, { blocks: ours }, theirs, options)!;
    expect(merged.conflicts).toEqual([]);
    expect(merged.doc.blocks.map(({ id }) => id)).toEqual(["q", "c"]);
    expect(toMarkdown(merged.doc)).toBe("> New\n>\n> a\n>\n> Edited\n\n> [!NOTE]\n> New\n>\n> d\n>\n> Edited\n");
  });

  test("is a conflict when a paragraph was typed at the top of a quote in the file and another added to it in the editor", () => {
    const quote = saved([["a", "b"].map(typed)], "quote");
    expect(save(quote, withTop(quote, 0, "New"), edits["add after"]("b"), "quote")).toBe("conflict");
  });

  test("is a conflict when a paragraph without an id was deleted in the editor and moved to another quote in the file", () => {
    const [a, x, b] = ["a", "x", "b"].map(typed);
    const [[savedA], [savedB]] = saved([[a!], [b!]], "quote") as [Line[], Line[]];
    const base = [[savedA!, x!], [savedB!]];
    expect(save(base, [[savedA!], [savedB!, x!]], edits.delete("x"), "quote")).toBe("conflict");
    expect(save(base, [[savedA!, x!], [savedB!, typed("y")]], edits.delete("x"), "quote")).toEqual([["a"], ["b", "y"]]);
  });

  test("is a conflict when the whole list was deleted in the editor", () => {
    expect(save(abc, withTop(abc, 0, "New"), () => [])).toBe("conflict");
  });

  test("is a conflict in a list that has no id yet", () => {
    const base = [["a", "b"].map(typed)];
    expect(save(base, withTop(base, 0, "New"), edits.reword("b"))).toBe("conflict");
  });

  test("is a conflict when the document had a line without an id in that list, and the file was saved since", () => {
    // The line's id follows from the list's, so it has another one now.
    const base = [[...abc[0]!, typed("d")]];
    expect(save(base, withTop(base, 0, "New"), edits.delete("d"))).toEqual([["New", "a", "b", "c"]]);
    expect(save(base, saved(withTop(base, 0, "New")), edits.delete("d"))).toBe("conflict");
  });

  test.each<Form>(["list", "quote"])("random changes in the file to a %s: an edit lands on its own line in its own list, or is a conflict", (form) => {
    const step = fc.record({ kind: fc.constantFrom("top", "top", "top", "add", "delete", "move", "swap", "join", "split", "save"), list: fc.nat(5), item: fc.nat(9), to: fc.nat(5) });
    let atTop = 0;
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 3 }), fc.array(step, { maxLength: 2 }), fc.array(step, { minLength: 1, maxLength: 4 }), fc.constantFrom<Edit>("reword", "delete", "add after"), fc.nat(20), (sizes, before, outside, edit, pick) => {
        let made = 0;
        const line = (): Line => typed(`Line ${made++}`);
        const apply = (lists: Lists, { kind, list, item, to }: { kind: string; list: number; item: number; to: number }): Lists => {
          const at = list % lists.length;
          const own = lists[at]!;
          const on = item % own.length;
          const withLists = (changes: Readonly<Record<number, readonly Line[]>>): Lists => lists.map((each, index) => changes[index] ?? each).filter((each) => each.length > 0);
          switch (kind) {
            case "top": return withLists({ [at]: [line(), ...own] });
            case "add": return withLists({ [at]: [...own.slice(0, on + 1), line(), ...own.slice(on + 1)] });
            case "delete": return own.length > 1 ? withLists({ [at]: own.filter((_, index) => index !== on) }) : lists;
            case "move": {
              const target = to % lists.length;
              return target === at || own.length === 1 ? lists : withLists({ [at]: own.filter((_, index) => index !== on), [target]: [...lists[target]!, own[on]!] });
            }
            case "swap": return withLists({ [at]: lists[to % lists.length]!, [to % lists.length]: own });
            case "join": return at + 1 < lists.length ? [...lists.slice(0, at), [...own, ...lists[at + 1]!], ...lists.slice(at + 2)] : lists;
            case "split": return on > 0 ? [...lists.slice(0, at), own.slice(0, on), own.slice(on), ...lists.slice(at + 1)] : lists;
            default: return saved(lists, form);
          }
        };
        const base = before.reduce(apply, saved(sizes.map((size) => Array.from({ length: size }, line)), form));
        const theirs = outside.reduce(apply, base);
        const all = base.flat();
        const on = all[pick % all.length]!.text;
        const merged = save(base, theirs, edits[edit](on), form);
        // A list no line of which has an id can't be found, and one that was deleted in the editor is a conflict.
        const list = base.find((each) => each.some(({ text }) => text === on))!;
        // In a quote only one side may add or delete.
        const mayMerge = form === "list" ? !(edit === "delete" && list.length === 1) : edit === "reword";
        if (outside.every(({ kind }) => kind === "top") && list.some(({ comment }) => comment) && mayMerge) {
          expect(merged).not.toBe("conflict");
          atTop++;
        }
        if (merged === "conflict") return;
        const now = theirs.map((list) => list.map(({ text }) => text));
        const isThere = now.flat().includes(on);
        if (edit === "reword") expect(isThere).toBe(true);
        if (edit !== "add after") {
          expect(merged).toEqual(now.map((list) => edited(list, edit, on)).filter((list) => list.length > 0));
          return;
        }
        // The added line is in one list, and after the line it was added after when that is still there: one typed there in the file can be between.
        expect(merged.map((list) => list.filter((text) => text !== "Added"))).toEqual(now);
        const withAdded = merged.find((texts) => texts.includes("Added"));
        expect(withAdded).toBeDefined();
        if (isThere) expect(withAdded!.slice(0, withAdded!.indexOf("Added"))).toContain(on);
      }),
      { numRuns: propertyRuns() },
    );
    expect(atTop).toBeGreaterThan(propertyRuns() / (form === "list" ? 20 : 50));
  });

  test("a long file of lists", () => {
    const base = saved(Array.from({ length: 1_000 }, (_, l) => Array.from({ length: 5 }, (_, i) => typed(`Line ${l}.${i}`))));
    const theirs = base.map((list, l) => [typed(`New ${l}`), ...list]);
    const [before, now] = [base, theirs].map((lists) => ({ ...readMarkdownFile(fileOf(lists), options), writtenTwice: idsWrittenTwice(fileOf(lists)) }));
    // Only the step that finds the lists: reading and merging the two files takes five times as long, with or without it.
    const { ms, value } = timeFastest(() => withListsByItems(before!, now!, options.schema));
    expect(ms).toBeLessThan(timeBudgetMs());
    const idsOf = ({ blocks }: Doc) => blocks.filter(({ type }) => type === "bullet_list").map(({ id }) => id);
    expect(idsOf(value.doc)).toEqual(idsOf(before!.doc));
    expect(idsOf(now!.doc)).not.toEqual(idsOf(before!.doc));
  });
});
