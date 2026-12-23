import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chartBlock, readChartSource, parseChartSource, type ChartTableSource } from "@molat/charts";
import { contentText, createEditor, defaultSchemaSpec, findBlock, findBlockSuggestions, textBlocks, type Doc } from "@molat/engine";
import { fromHTML } from "@molat/format";
import { describe, expect, it } from "vitest";
import { editBlock, selectedBlock } from "../src/block-edits.ts";
import { dinnerPlan } from "../src/dinner-plan.ts";
import { benchmarkRun, latencyReport } from "../src/latency-report.ts";
import { launchChecklist, reviewedChecklist } from "../src/launch-checklist.ts";
import { ledgerLine } from "../src/ledger-line.ts";
import { lineDiff } from "../src/line-diff.ts";
import { openingDocument, visitorActor } from "../src/opening-document.ts";

const page = readFileSync(join(import.meta.dirname, "../../../site/index.html"), "utf8");
const words = (doc: Doc): string[] => [...textBlocks(doc)].map((block) => contentText(block.content ?? []));

/** The text of the static documents under an attribute, which visitors see until the editor is there. */
function staticText(attribute: string): string[][] {
  return [...page.matchAll(new RegExp(`${attribute}[^>]*>(.*?)</div>\n`, "gs"))].map((match) => {
    const doc = fromHTML(match[1]!.replace(/<div class="chart-place"><\/div>/, "").replace(/<div class="chart-place">$/, ""), defaultSchemaSpec);
    if (!doc.ok) throw new Error(doc.error.message);
    return words(doc.value);
  });
}

describe("the page's static text", () => {
  it("is what each editor opens with", () => {
    expect(staticText("data-opening-document")).toEqual([words(openingDocument)]);
    expect(staticText("data-ledger-document")).toEqual([[ledgerLine]]);
    expect(staticText("data-desk-document")).toEqual([words(dinnerPlan), words(dinnerPlan)]);
    expect(staticText("data-suggestions-document")[0]).toEqual(words(reviewedChecklist()).filter((text) => text !== ""));
    const report = page.slice(page.indexOf("data-report-document"), page.indexOf('data-reset data-live-control disabled>Put'));
    for (const text of words(latencyReport)) expect(report.replace(/<[^>]*>/g, ""), text).toContain(text);
    expect(report).toContain(benchmarkRun);
  });
});

describe("what search engines, link previews and agents read", () => {
  it("is the headline as it stands with the agent's suggestion", () => {
    const sentence = "People and agents edit the same document";
    expect(words(openingDocument)[0]).toBe(`${sentence}.`);
    expect(page).toContain(`<title>Molat: ${sentence[0]!.toLowerCase()}${sentence.slice(1)}</title>`);
    for (const tag of ['name="description"', 'property="og:title"', 'property="og:description"']) expect(page.match(new RegExp(`<meta ${tag} content="([^"]*)"`))?.[1], tag).toContain(sentence);
  });
});

describe("the latency report", () => {
  it("draws its chart from its table, and starts with the same numbers", () => {
    const { attrs } = findBlock(latencyReport, "chart")!;
    const state = readChartSource(latencyReport, parseChartSource(attrs!.source) as ChartTableSource);
    expect(state.status).toBe("ok");
    const editor = createEditor({ doc: latencyReport, blocks: [chartBlock] });
    expect(editor.run("updateChart", { blockId: "chart" }).ok).toBe(true);
    expect((findBlock(editor.doc, "chart")!.attrs!.csv as string).trim()).toBe(attrs!.csv);
  });
});

describe("block edits in suggestion mode", () => {
  const edited = (name: Parameters<typeof editBlock>[1], blockId = "announce") => {
    const editor = createEditor({ doc: reviewedChecklist(), actor: visitorActor });
    editor.command("setSuggesting", { on: true });
    const caret = { blockId, offset: 0 };
    editor.apply({ ops: [], actor: visitorActor, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    return { editor, result: editBlock(editor, name) };
  };

  it("makes each edit a suggestion, and rejecting everything gives the first document back", () => {
    for (const name of ["up", "down", "quote", "list", "remove"] as const) {
      const { editor, result } = edited(name);
      expect(result?.ok, name).toBe(true);
      const mine = findBlockSuggestions(editor.doc).filter(({ author }) => author.id === "you");
      expect(mine.length, name).toBeGreaterThan(0);
      const ids = [...new Set(findBlockSuggestions(editor.doc).map(({ suggestion }) => suggestion))];
      expect(editor.command("rejectSuggestions", { suggestions: ids }).ok, name).toBe(true);
      expect(words(editor.doc), name).toEqual(words(launchChecklist));
    }
  });

  it("works on the whole list from inside it, and stops at the top", () => {
    const { editor } = edited("down", "task-1-text");
    expect(selectedBlock(editor)).toBe("tasks");
    const top = edited("up", "publish");
    expect(top.result).toBeNull();
  });
});

describe("lineDiff", () => {
  const diff = (before: string, after: string): string => lineDiff(before, after).map(({ kind, text }) => `${kind === "same" ? " " : kind === "added" ? "+" : "-"}${text}`).join("|");

  it("shows only the lines that changed", () => {
    expect(diff("a\nb\nc\nd", "a\nB\nc\nd")).toBe(" a|-b|+B| c| d");
    expect(diff("a\nb\nc\nd\ne", "a\nx\nc\ny\ne")).toBe(" a|-b|+x| c|-d|+y| e");
    expect(diff("a\nb", "a\nb")).toBe(" a| b");
    expect(diff("a", "a\nb")).toBe(" a|+b");
  });

  it("compares very long changes as a whole", () => {
    const many = (text: string) => Array.from({ length: 3000 }, (_, at) => `${text}${at}`).join("\n");
    expect(lineDiff(many("a"), many("b"))).toHaveLength(6000);
  });
});
