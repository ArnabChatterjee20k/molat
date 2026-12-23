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

/** A heading and the items of the list under it, each with an id of its own that the file may lack. */
interface Item {
  readonly id: string;
  readonly text: string;
  readonly isDone?: boolean;
}
interface Section {
  readonly heading: Item;
  readonly listId: string;
  readonly items: readonly Item[];
}

const paragraph = (id: string, text: string, type = "paragraph"): Block => ({ id, type, content: [{ text }] });
const itemBlock = ({ id, text, isDone }: Item): Block => ({ id, type: "task_item", attrs: { checked: isDone === true }, children: [paragraph(`${id}p`, text)] });
const docOf = (sections: readonly Section[]): Doc => ({
  blocks: [
    paragraph("title", "Log"),
    ...sections.flatMap(({ heading, listId, items }): Block[] => [{ ...paragraph(heading.id, heading.text, "heading"), attrs: { level: 2 } }, { id: listId, type: "task_list", children: items.map(itemBlock) }]),
  ],
});
const plain = (doc: Doc): string => toMarkdown(doc, { ids: false });
/** The file: only the title has its id. */
const fileOf = (sections: readonly Section[]): string => `Log <!-- b:title -->\n${plain(docOf(sections)).slice("Log\n".length)}`;

const word = fc.constantFrom("milk", "standup", "eggs");
const sectionTexts = fc.record({ heading: fc.constantFrom("Today", "Shop", "Plan"), items: fc.array(word, { minLength: 1, maxLength: 4 }) });
const step = fc.record({ kind: fc.nat(5), section: fc.nat(9), item: fc.nat(9), texts: sectionTexts });

describe("blocks with the same text that have no ids", () => {
  test("an edit is never lost, doubled or made to another block without a conflict", () => {
    let merges = 0;
    fc.assert(
      fc.property(fc.array(sectionTexts, { minLength: 1, maxLength: 4 }), fc.boolean(), fc.array(step, { minLength: 1, maxLength: 3 }), fc.array(step, { minLength: 1, maxLength: 2 }), (texts, addsOutside, outside, inEditor) => {
        let made = 0;
        const sectionOf = ({ heading, items }: { heading: string; items: readonly string[] }): Section => ({ heading: { id: `s${made++}`, text: heading }, listId: `s${made++}`, items: items.map((text) => ({ id: `s${made++}`, text })) });
        const base = texts.map(sectionOf);
        const edited = (sections: readonly Section[], { kind, section, item, texts: added }: typeof step extends fc.Arbitrary<infer T> ? T : never, side: "ours" | "theirs"): Section[] => {
          const at = section % sections.length;
          const own = sections[at]!;
          const on = item % own.items.length;
          const withItems = (items: readonly Item[]): Section[] => sections.map((each, index) => (index === at ? { ...own, items } : each));
          const change = (patch: Partial<Item>): Section[] => withItems(own.items.map((each, index) => (index === on ? { ...each, ...patch } : each)));
          // Outside, one run only adds or only takes away: a copy added where another was removed can't be seen in a file.
          if (side === "theirs" && addsOutside) {
            if (kind % 2) return [...sections.slice(0, at), sectionOf(added), ...sections.slice(at)];
            return withItems([...own.items.slice(0, on), { id: `s${made++}`, text: added.items[0]! }, ...own.items.slice(on)]);
          }
          if (kind === 0 && own.items.length > 1) return withItems(own.items.filter((_, index) => index !== on));
          if (kind === 1 && sections.length > 1) return sections.filter((_, index) => index !== at);
          // Without an id, a block reworded outside is one block gone and another one added.
          const newId = (): { id?: string } => (side === "theirs" ? { id: `s${made++}` } : {});
          if (kind === 2) return sections.map((each, index) => (index === at ? { ...own, heading: { ...own.heading, ...newId(), text: `${side} heading ${made++}` } } : each));
          if (kind === 3) return change({ isDone: true });
          if (kind === 4 && side === "ours") return withItems([...own.items.slice(0, on + 1), { id: `s${made++}`, text: `added ${made}` }, ...own.items.slice(on + 1)]);
          return change({ ...newId(), text: `${side} ${made++}` });
        };
        const theirs = outside.reduce<readonly Section[]>((sections, each) => edited(sections, each, "theirs"), base);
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

        // The same merge when every block is known by an id. A list that starts with another item may be the same list or a new one.
        const startOf = new Map(base.map(({ listId, items }) => [listId, items[0]!.id]));
        const withNewLists = theirs.map((section) => (startOf.has(section.listId) && startOf.get(section.listId) !== section.items[0]!.id ? { ...section, listId: `${section.listId}-new` } : section));
        const known = [theirs, withNewLists].map((side) => mergeByBlock(docOf(base), docOf(ours), docOf(side))).filter((merge) => merge?.conflicts.length === 0);
        expect(known.map((merge) => plain(merge!.doc))).toContain(plain(merged.doc));
        merges++;
      }),
      { numRuns: propertyRuns() },
    );
    // Not everything may be a conflict.
    expect(merges).toBeGreaterThan(propertyRuns() / 10);
  });

  test("a long file of equal blocks", () => {
    const base = `Log <!-- b:title -->\n\n${"x\n\n---\n\n".repeat(2_000)}`;
    const doc = readMarkdownFile(base, options).doc;
    const { ms, value } = timeFastest(() => mergeIntoFile(base, { blocks: [paragraph("title", "Journal"), ...doc.blocks.slice(1)] }, `${base}x\n`, options));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(value?.doc.blocks).toHaveLength(4_002);
  });
});
