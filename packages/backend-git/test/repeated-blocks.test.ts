import { defaultSchemaSpec, type Block, type Doc } from "@molat/engine";
import { toMarkdown } from "@molat/format";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { readMarkdownFile } from "../src/markdown-file.ts";
import { mergeByBlock } from "../src/merge-blocks.ts";
import { mergeIntoFile } from "../src/merge-file.ts";

const options = { schema: defaultSchemaSpec, maxLength: 8 * 1024 * 1024, maxWork: 100_000_000 };

/** A line of the file. `id` says which block it is, whatever the file says; `comment` is the id comment it has, if any. */
interface Line {
  readonly id: string;
  readonly text: string;
  readonly isDone?: boolean;
  readonly comment?: string;
}
/** A heading and the list under it. */
interface Section {
  readonly heading: Line;
  readonly listId: string;
  readonly items: readonly Line[];
}

const paragraph = (id: string, text: string, type = "paragraph"): Block => ({ id, type, content: [{ text }] });
const itemBlock = ({ id, text, isDone }: Line): Block => ({ id, type: "task_item", attrs: { checked: isDone === true }, children: [paragraph(`${id}p`, text)] });
const docOf = (sections: readonly Section[]): Doc => ({
  blocks: [
    paragraph("title", "Log"),
    ...sections.flatMap(({ heading, listId, items }): Block[] => [{ ...paragraph(heading.id, heading.text, "heading"), attrs: { level: 2 } }, { id: listId, type: "task_list", children: items.map(itemBlock) }]),
  ],
});
const plain = (doc: Doc): string => toMarkdown(doc, { ids: false });
/** The document's lines, without the items added in the editor, and which list each of those is in: among equal lines, more than one place for them is right. */
const withPlaces = (doc: Doc): { readonly lines: string; readonly added: string } => {
  const lines = plain(doc).split("\n");
  const isAdded = (line: string): boolean => / added \d+$/.test(line);
  const added = lines.flatMap((line, at) => (isAdded(line) ? [`${line} in list ${lines.slice(0, at).filter((each) => each === "").length}`] : []));
  return { lines: lines.filter((line) => !isAdded(line)).join("\n"), added: added.sort().join("\n") };
};
const linesOf = (sections: readonly Section[]): Line[] => sections.flatMap(({ heading, items }) => [heading, ...items]);
const fileOf = (sections: readonly Section[]): string => {
  const end = ({ comment }: Line): string => `${comment ? ` ${comment}` : ""}\n`;
  return `Log <!-- b:title -->\n\n${sections.map(({ heading, items }) => `## ${heading.text}${end(heading)}\n${items.map((item) => `- [${item.isDone ? "x" : " "}] ${item.text}${end(item)}`).join("")}`).join("\n")}`;
};
const mapLines = (sections: readonly Section[], change: (line: Line) => Line): Section[] => sections.map((section) => ({ ...section, heading: change(section.heading), items: section.items.map(change) }));
/** The file after a save: every line has its ids. */
const saved = (sections: readonly Section[]): Section[] => {
  const comments = [...toMarkdown(readMarkdownFile(fileOf(sections), options).doc, { ids: true }).matchAll(/<!-- b:\S+ -->/g)].slice(1).map(([comment]) => comment);
  const byId = new Map(linesOf(sections).map(({ id }, at) => [id, comments[at]!]));
  return mapLines(sections, (line) => ({ ...line, comment: byId.get(line.id)! }));
};

const word = fc.constantFrom("milk", "standup", "eggs");
const sectionTexts = fc.record({ heading: fc.constantFrom("Today", "Shop", "Plan"), items: fc.array(word, { minLength: 1, maxLength: 4 }) });
const stepShape = { section: fc.nat(9), item: fc.nat(9), texts: sectionTexts };
const adding = fc.record({ kind: fc.constantFrom("add section" as const, "add item" as const, "copy section" as const, "drop comment" as const, "tick" as const), ...stepShape });
const changing = fc.record({ kind: fc.constantFrom("delete item" as const, "delete section" as const, "reword heading" as const, "reword item" as const, "drop comment" as const, "tick" as const), ...stepShape });
const editing = fc.record({ kind: fc.constantFrom("delete item" as const, "delete section" as const, "reword heading" as const, "reword item" as const, "tick" as const, "add after" as const, "swap" as const), ...stepShape });
type StepOf<A> = A extends fc.Arbitrary<infer T> ? T : never;
type Step = StepOf<typeof adding> | StepOf<typeof changing> | StepOf<typeof editing>;

const history = fc.record({
  first: fc.array(sectionTexts, { minLength: 1, maxLength: 3 }),
  /** Whether the first part was saved from the editor, and whether its ids are the editor's own. */
  isSaved: fc.boolean(),
  hasEditorIds: fc.boolean(),
  typed: fc.array(adding, { maxLength: 3 }),
  // Outside, one run only adds or only takes away: a copy added where another was removed can't be seen in a file.
  outside: fc.oneof<fc.Arbitrary<Step[]>[]>(fc.array(adding, { minLength: 1, maxLength: 3 }), fc.array(changing, { minLength: 1, maxLength: 3 })),
  isSavedOutside: fc.boolean(),
  inEditor: fc.array(editing, { minLength: 1, maxLength: 2 }),
});

describe("blocks with the same text that can't all be told by an id", () => {
  test("an edit is never lost, doubled or made to another block without a conflict", () => {
    let merges = 0;
    fc.assert(
      fc.property(history, ({ first, isSaved, hasEditorIds, typed, outside, isSavedOutside, inEditor }) => {
        let made = 0;
        const next = (): string => `s${made++}`;
        const sectionOf = ({ heading, items }: { heading: string; items: readonly string[] }): Section => ({ heading: { id: next(), text: heading }, listId: next(), items: items.map((text) => ({ id: next(), text })) });
        const edited = (sections: readonly Section[], { kind, section, item, texts: added }: Step, side: "ours" | "theirs"): readonly Section[] => {
          const at = section % sections.length;
          const own = sections[at]!;
          const on = item % own.items.length;
          const withSection = (changed: Section): Section[] => sections.map((each, index) => (index === at ? changed : each));
          const change = (patch: Partial<Line>): Section[] => withSection({ ...own, items: own.items.map((each, index) => (index === on ? { ...each, ...patch } : each)) });
          const insert = (index: number, line: Line): Section[] => withSection({ ...own, items: [...own.items.slice(0, index), line, ...own.items.slice(index)] });
          // Without an id, a block reworded outside is one block gone and another one added.
          const reworded = (line: Line): Line => ({ ...line, text: `${side} ${made++}`, ...(side === "theirs" && !line.comment ? { id: next() } : {}) });
          switch (kind) {
            case "add section": return [...sections.slice(0, at), sectionOf(added), ...sections.slice(at)];
            case "add item": return insert(on, { id: next(), text: added.items[0]! });
            case "add after": return insert(on + 1, { id: next(), text: `added ${made}` });
            case "copy section": return [...sections.slice(0, at), { ...mapLines([own], (line) => ({ ...line, id: next() }))[0]!, listId: next() }, ...sections.slice(at)];
            case "delete item": return own.items.length > 1 ? withSection({ ...own, items: own.items.filter((_, index) => index !== on) }) : sections;
            case "delete section": return sections.length > 1 ? sections.filter((_, index) => index !== at) : sections;
            case "reword heading": return withSection({ ...own, heading: reworded(own.heading) });
            case "reword item": return own.items[on]!.text.startsWith("added") ? sections : change(reworded(own.items[on]!));
            case "drop comment": return change({ comment: "", ...(own.items[on]!.text.startsWith("theirs") ? { id: next() } : {}) });
            case "tick": return change({ isDone: true });
            case "swap": return withSection({ ...own, items: [...own.items.slice(1), own.items[0]!] });
          }
        };
        const typedIn = first.map(sectionOf);
        const ownIds = (line: Line): Line => ({ ...line, comment: line.comment!.replace(/[^\s/:]{10,}/g, () => `e${next()}`) });
        const firstFile = isSaved ? (hasEditorIds ? mapLines(saved(typedIn), ownIds) : saved(typedIn)) : typedIn;
        const base = typed.reduce<readonly Section[]>((sections, each) => edited(sections, each, "theirs"), firstFile);
        // Someone who takes a line's id away, or copies it, and then saves from an editor can leave exactly the file that
        // an ordinary edit leaves: no merge can tell those apart, so the two don't come together here.
        const isCopied = outside.some(({ kind }) => kind === "copy section");
        const changed = outside.filter(({ kind }) => !(isCopied || isSavedOutside) || kind !== "drop comment").reduce<readonly Section[]>((sections, each) => edited(sections, each, "theirs"), base);
        const theirs = isSavedOutside && !isCopied ? saved(changed) : changed;
        const ours = inEditor.reduce<readonly Section[]>((sections, each) => edited(sections, each, "ours"), base);

        // The editor has the ids the file was read with.
        const loadedIds = new Map<string, string>();
        const pairIds = (own: readonly Block[], loaded: readonly Block[]): void => own.forEach((block, at) => {
          loadedIds.set(block.id, loaded[at]!.id);
          pairIds(block.children ?? [], loaded[at]!.children ?? []);
        });
        pairIds(docOf(base).blocks, readMarkdownFile(fileOf(base), options).doc.blocks);
        const asLoaded = (block: Block): Block => ({ ...block, id: loadedIds.get(block.id) ?? block.id, ...(block.children ? { children: block.children.map(asLoaded) } : {}) });
        const merged = mergeIntoFile(fileOf(base), { blocks: docOf(ours).blocks.map(asLoaded) }, fileOf(theirs), options);
        if (!merged || merged.conflicts.length > 0) return;

        // What was deleted in the editor is gone.
        const idsOf = (blocks: readonly Block[]): string[] => blocks.flatMap(({ id, children }) => [id, ...idsOf(children ?? [])]);
        const inEditorNow = new Set(idsOf(docOf(ours).blocks.map(asLoaded)));
        const inMerge = new Set(idsOf(merged.doc.blocks));
        expect([...loadedIds.values()].filter((id) => !inEditorNow.has(id) && inMerge.has(id))).toEqual([]);

        // The same merge when every block is known by an id. A list that starts with another item may be the same list or a new one.
        const startOf = new Map(base.map(({ listId, items }) => [listId, items[0]!.id]));
        const withNewLists = theirs.map((section) => (startOf.has(section.listId) && startOf.get(section.listId) !== section.items[0]!.id ? { ...section, listId: `${section.listId}-new` } : section));
        const known = [theirs, withNewLists].map((side) => mergeByBlock(docOf(base), docOf(ours), docOf(side))).filter((merge) => merge?.conflicts.length === 0);
        expect(known.map((merge) => withPlaces(merge!.doc))).toContainEqual(withPlaces(merged.doc));
        const inTheirs = new Map(linesOf(theirs).map(({ id, text }) => [id, text]));
        // An added item is after a line with the text it was added after, when the merge has one in that list.
        const lines = plain(merged.doc).split("\n");
        for (const { items } of ours) {
          items.forEach(({ text }, at) => {
            if (!text.startsWith("added")) return;
            const inFile = lines.findIndex((line) => line.endsWith(text));
            const listStart = lines.lastIndexOf("", inFile) + 1;
            const listEnd = lines.indexOf("", inFile) < 0 ? lines.length : lines.indexOf("", inFile);
            const before = items.slice(0, at).findLast((item) => !item.text.startsWith("added"));
            // As the merge has it: as reworded in the editor, or else in the file.
            const followed = before && inTheirs.has(before.id) ? (before.text.startsWith("ours") ? before.text : inTheirs.get(before.id)!) : undefined;
            if (followed === undefined) return;
            const places = lines.slice(listStart, listEnd).flatMap((line, index) => (line.endsWith(` ${followed}`) ? [listStart + index] : []));
            if (places.length > 0) expect(Math.min(...places)).toBeLessThan(inFile);
          });
        }
        merges++;
      }),
      {
        numRuns: propertyRuns(),
        // A line typed at the top of a list took the list's id away, and the list stayed when its section was deleted in the editor.
        examples: [
          [
            {
              first: [{ heading: "Today", items: ["eggs", "milk"] }, { heading: "Today", items: ["milk"] }],
              isSaved: true,
              hasEditorIds: false,
              typed: [],
              outside: [
                { kind: "add item", section: 1, item: 0, texts: { heading: "Today", items: ["eggs"] } },
                { kind: "add item", section: 0, item: 0, texts: { heading: "Today", items: ["eggs"] } },
                { kind: "add section", section: 0, item: 0, texts: { heading: "Today", items: ["standup"] } },
              ],
              isSavedOutside: true,
              inEditor: [
                { kind: "delete item", section: 0, item: 0, texts: { heading: "Today", items: ["milk"] } },
                { kind: "delete section", section: 3, item: 0, texts: { heading: "Today", items: ["milk"] } },
              ],
            },
          ],
        ],
      },
    );
    // Not everything may be a conflict.
    expect(merges).toBeGreaterThan(propertyRuns() / 10);
  });

  describe("a line typed in the file, whose text no other line has (#1156)", () => {
    /** The file with `lines` as items of one list, or as paragraphs; `ids` has the comment each line got at the last save. */
    const listFile = (lines: readonly string[], ids: ReadonlyMap<string, string>, isList: boolean): string =>
      `Log <!-- b:title -->\n\n${lines.map((line) => `${isList ? "- " : ""}${line}${ids.has(line) ? ` ${ids.get(line)}` : ""}`).join(isList ? "\n" : "\n\n")}\n`;
    /** Saves an edit of the line `edited`, to `text` or away, over a file that was `before` and has `after` now. */
    const save = (before: readonly string[], after: readonly string[], edited: string, text: string | null, isList: boolean, isSavedAgain = false) => {
      const commentsOf = (file: string, lines: readonly string[]): Map<string, string> => {
        const saved = toMarkdown(readMarkdownFile(file, options).doc, { ids: true });
        return new Map(lines.map((line) => [line, new RegExp(`(?:^|- )${line} (<!-- b:\\S+ -->)`, "m").exec(saved)![1]!]));
      };
      const ids = commentsOf(listFile(before, new Map(), isList), before);
      const base = listFile(before, ids, isList);
      const typed = listFile(after, ids, isList);
      const theirs = isSavedAgain ? listFile(after, commentsOf(typed, after), isList) : typed;
      const doc = readMarkdownFile(base, options).doc;
      const changed = (blocks: readonly Block[]): Block[] => blocks.flatMap((block): Block[] => {
        const own = block.type === "list_item" ? block.children![0]! : block;
        const isEdited = (own.content?.[0] as { text?: string } | undefined)?.text === edited;
        if (isEdited && text === null) return [];
        if (isEdited && own === block) return [{ ...block, content: [{ text: text! }] }];
        return [block.children ? { ...block, children: changed(block.children) } : block];
      });
      const merged = mergeIntoFile(base, { blocks: changed(doc.blocks) }, theirs, options);
      if (!merged || merged.conflicts.length > 0) return "conflict";
      return plain(merged.doc).split("\n").map((line) => line.replace(/^- /, "")).filter((line) => line !== "" && line !== "Log");
    };

    test.each([true, false])("can be edited after lines were typed right above and below it (in a list: %s)", (isList) => {
      for (const isSavedAgain of [false, true]) {
        const around = ["One", "Above", "Two", "Below", "Three"];
        expect(save(["One", "Two", "Three"], around, "Two", "Two!", isList, isSavedAgain)).toEqual(["One", "Above", "Two!", "Below", "Three"]);
        expect(save(["One", "Two", "Three"], around, "Two", null, isList, isSavedAgain)).toEqual(["One", "Above", "Below", "Three"]);
        expect(save(["Two"], ["Above", "Two", "Below"], "Two", "Two!", false, isSavedAgain)).toEqual(["Above", "Two!", "Below"]);
      }
    });

    test.each([
      ["was deleted, and typed again in another place", ["One", "Two", "Three", "Four"], ["One", "Three", "New", "Two", "Newer", "Four"]],
      ["is in a list where every other line was replaced", ["One", "Two", "Three"], ["New", "Two", "Newer"]],
    ])("is still a conflict when it %s", (_, before, after) => {
      // The id comment went with the line that was deleted, and a save gave the new line the same id.
      expect(save(before, after, "Two", "Two!", false, true)).toBe("conflict");
      expect(save(before, after, "Two", null, false, true)).toBe("conflict");
    });

    test("no edit is refused, whatever lines were typed around it", () => {
      const lines = Array.from({ length: 10 }, (_, at) => `Line ${at}`);
      fc.assert(
        fc.property(fc.array(fc.nat(10), { minLength: 1, maxLength: 8 }), fc.nat(9), fc.boolean(), fc.boolean(), fc.boolean(), (typedAt, at, isDeleted, isList, isSavedAgain) => {
          // A new line at the top of a list takes the list's id away, and one for the whole list is another matter.
          const places = typedAt.map((place) => (isList ? Math.max(place, 1) : place));
          const typed = lines.flatMap((line, index) => [...places.flatMap((place, n) => (place === index ? [`New ${n}`] : [])), line]).concat(places.flatMap((place, n) => (place === 10 ? [`New ${n}`] : [])));
          const edited = `Line ${at}`;
          expect(save(lines, typed, edited, isDeleted ? null : "Edited", isList, isSavedAgain)).toEqual(typed.flatMap((line) => (line !== edited ? [line] : isDeleted ? [] : ["Edited"])));
        }),
        { numRuns: propertyRuns() },
      );
    });
  });

  test("a long file of equal blocks", () => {
    const base = `Log <!-- b:title -->\n\n${"x\n\n---\n\n".repeat(2_000)}`;
    const doc = readMarkdownFile(base, options).doc;
    const { ms, value } = timeFastest(() => mergeIntoFile(base, { blocks: [paragraph("title", "Journal"), ...doc.blocks.slice(1)] }, `${base}x\n`, options));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(value?.doc.blocks).toHaveLength(4_002);
  });
});
