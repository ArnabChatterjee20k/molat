// Checks the default stylesheet against the design rules in AGENTS.md.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { contrast, darkSurface, over, parsePaint, resolveLightDark, reviewStacks, white } from "../../../test-support/contrast.ts";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Every `selector { body }` rule, with nested @media rules flattened. */
function rules(): { selector: string; body: string }[] {
  const found: { selector: string; body: string }[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) found.push({ selector: match[1]!.trim(), body: match[2]! });
  return found;
}

/** The colour tokens. */
const tokens = () => rules().find(({ selector, body }) => selector === ":root" && body.includes("--molat-text:"))!.body;

function declarations(property: string): string[] {
  return rules().flatMap(({ body }) =>
    [...body.matchAll(new RegExp(`(?:^|;|\\s)${property}\\s*:\\s*([^;]+)`, "g"))].map((match) => match[1]!.trim()),
  );
}

describe("styles.css", () => {
  test("each rule for .molat-visually-hidden is written once, so two copies can't drift", () => {
    expect(rules().filter(({ selector }) => selector === ".molat-visually-hidden")).toHaveLength(1);
  });

  test("transitions name only transform and opacity, never all", () => {
    for (const value of declarations("transition")) {
      if (value === "none") continue;
      for (const part of value.split(",")) {
        expect(part.trim().split(/\s+/)[0], value).toMatch(/^(transform|opacity)$/);
      }
    }
  });

  test("no ease-in curves and no scale(0)", () => {
    expect(css).not.toMatch(/ease-in(?!-out)/);
    expect(css).not.toMatch(/scale\(0\)/);
  });

  test("UI motion stays at or under 300ms", () => {
    for (const ms of css.matchAll(/(\d+)ms/g)) expect(Number(ms[1])).toBeLessThanOrEqual(300);
  });

  test("the unknown-content notice never animates, and takes no space while empty", () => {
    const notices = rules().filter(({ selector }) => selector.includes("molat-unknown-notice"));
    expect(notices.length).toBeGreaterThan(0);
    for (const { selector, body } of notices) expect(body, selector).not.toMatch(/\b(transition|animation)\s*:/);
    const empty = notices.find(({ selector }) => selector === ".molat-unknown-notice:empty")!;
    expect(empty.body).toMatch(/padding:\s*0/);
    expect(empty.body).toMatch(/border:\s*0/);
    // It sits below the text box: space above it would push the document down when it appears.
    const filled = notices.find(({ selector }) => selector === ".molat-unknown-notice")!;
    expect(filled.body).toMatch(/margin:\s*8px 0 0/);
  });

  test("the refused-edit message never animates, and takes no space in the page", () => {
    const refused = rules().filter(({ selector }) => selector.includes("molat-refused-edit"));
    expect(refused.length).toBeGreaterThan(0);
    for (const { selector, body } of refused) expect(body, selector).not.toMatch(/\b(transition|animation)\s*:/);
    expect(refused.find(({ selector }) => selector === ".molat-refused-edit")!.body).toMatch(/height:\s*0/);
  });

  test("the Image popover's file option stays hidden while it is marked hidden", () => {
    expect(rules().some(({ selector, body }) => selector === ".molat-image-file[hidden]" && /display:\s*none/.test(body))).toBe(true);
  });

  test("the slash menu never animates", () => {
    const slash = rules().find(({ selector }) => selector === ".molat-slash-menu-content")!;
    expect(slash.body).toMatch(/transition:\s*none/);
    expect(slash.body).toMatch(/animation:\s*none/);
  });

  test("the find bar never animates", () => {
    const bar = rules().filter(({ selector }) => selector.includes("molat-find"));
    expect(bar.length).toBeGreaterThan(0);
    for (const { selector, body } of bar) expect(body, selector).not.toMatch(/\b(transition|animation)\s*:/);
  });

  test("the bubble menu grows from the selection at 0.97 over 150ms, and leaves faster", () => {
    const content = rules().find(({ selector, body }) => selector.startsWith(".molat-bubble-menu-content,") && body.includes("transform-origin"))!;
    expect(content.body).toMatch(/transform-origin:\s*var\(--transform-origin\)/);
    expect(content.body).toMatch(/transform 150ms var\(--molat-ease-out\)/);
    expect(css).toMatch(/--molat-ease-out:\s*cubic-bezier\(0\.23, 1, 0\.32, 1\)/);
    const ending = rules().find(({ selector }) => selector.startsWith(".molat-bubble-menu-content[data-ending-style]"))!;
    expect(ending.body).toMatch(/scale\(0\.97\)/);
    expect(ending.body).toMatch(/transition-duration:\s*100ms/);
    const instant = rules().find(({ selector }) => selector.startsWith(".molat-bubble-menu-content[data-molat-instant]"))!;
    expect(instant.body).toMatch(/transition:\s*none/);
  });

  test("the chart panel grows from the chart, with opacity and transform only, and holds still for reduced motion", () => {
    const grows = rules().find(({ selector, body }) => selector.includes(".molat-chart-panel-content") && body.includes("transform-origin"))!;
    expect(grows.body).toMatch(/transform-origin:\s*var\(--transform-origin\)/);
    expect(grows.body).toMatch(/opacity 150ms/);
    expect(grows.body).toMatch(/transform 150ms/);
    const starting = rules().find(({ selector }) => selector.includes(".molat-chart-panel-content[data-starting-style]"))!;
    expect(starting.body).toMatch(/scale\(0\.97\)/);
    const reduced = css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(reduced).toContain(".molat-chart-panel-content:is([data-starting-style], [data-ending-style])");
  });

  test("the presenter window never animates, and shares the slide theme variables", () => {
    for (const { selector, body } of rules().filter(({ selector }) => selector.includes("molat-presenter"))) {
      expect(body, selector).not.toMatch(/\b(transition|animation)\s*:/);
    }
    expect(rules().some(({ selector, body }) => /\.molat-presentation,\s*\.molat-presenter$/.test(selector) && body.includes("--molat-slide-background"))).toBe(true);
  });

  test("tooltips opened right after another skip their animation", () => {
    expect(rules().some(({ selector, body }) => selector.includes("[data-instant]") && selector.includes("tooltip") && /transition:\s*none/.test(body))).toBe(true);
  });

  test("popups opened or closed from the keyboard skip their animation", () => {
    for (const popup of [".molat-bubble-menu-content", ".molat-link-popover-content", ".molat-comment-popover-content", ".molat-chart-panel-content", ".molat-table-picker-content", ".molat-menu", "[data-slot=\"tooltip-content\"]"]) {
      const skips = rules().some(
        ({ selector, body }) => selector.includes(popup) && selector.includes("[data-molat-instant]") && /transition:\s*none/.test(body),
      );
      expect(skips, popup).toBe(true);
    }
    // data-modality is ui-sdk's hint for focus styles, not a record of how a popup opened.
    expect(css).not.toMatch(/data-modality/);
  });

  test("slides change instantly; only a click crossfades them, and not with reduced motion", () => {
    const slide = rules().filter(({ selector }) => selector.includes(".molat-slide") && !selector.includes("[data-entering]"));
    expect(slide.every(({ body }) => !/animation|transition/.test(body))).toBe(true);
    const entering = rules().filter(({ selector }) => selector === ".molat-slide[data-entering]");
    expect(entering.map(({ body }) => body.trim())).toEqual(["animation: molat-slide-in 180ms var(--molat-ease-out);", "animation: none;"]);
    const keyframes = css.match(/@keyframes molat-slide-in \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(keyframes.replace(/\s+/g, " ").trim()).toBe("from { opacity: 0; }");
  });

  test("the slide's fit-to-frame scaling only changes transform", () => {
    const body = rules().find(({ selector }) => selector === ".molat-slide-body")!;
    expect(body.body).toMatch(/transform:\s*scale\(var\(--molat-fit, 1\)\)/);
  });

  test("buttons answer a press with scale(0.97)", () => {
    expect(rules().some(({ selector, body }) => selector.includes(".molat-button:active") && /scale\(0\.97\)/.test(body))).toBe(true);
  });

  test("every :hover sits inside a (hover: hover) and (pointer: fine) query", () => {
    const gated = css.match(/@media \(hover: hover\) and \(pointer: fine\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    const outside = css.replace(gated, "");
    expect(outside).not.toMatch(/:hover/);
  });

  test("reduced motion removes the movement", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*transform:\s*none/);
  });

  test("review mark colours follow the page's colour scheme, not the operating system's", () => {
    for (const name of ["comment-background", "insertion-color", "insertion-background", "deletion-color", "deletion-background"]) {
      expect(css, name).toMatch(new RegExp(`--molat-${name}:\\s*light-dark\\(`));
    }
  });

  test("review mark text keeps 4.5:1 contrast in every stack of highlights, on a light and on a dark page", () => {
    const body = tokens();
    const token = (name: string, scheme: "light" | "dark") => parsePaint(resolveLightDark(new RegExp(`--molat-${name}:\\s*([^;]+);`).exec(body)![1]!, scheme));
    for (const [scheme, page] of [["light", white], ["dark", darkSurface]] as const) {
      for (const { layers, text } of reviewStacks()) {
        let background = page;
        for (const layer of layers) background = over(token(layer === "comment" ? "comment-background" : `${layer}-background`, scheme), background);
        const ratio = contrast(token(`${text}-color`, scheme).color, background);
        expect(ratio, `${scheme} ${layers.join(" > ")}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("one theme switch", () => {
  const repo = new URL("../../../", import.meta.url);
  const sources = ["packages/elements/src", "packages/embeds/src", "packages/view/src"].flatMap((folder) =>
    readdirSync(new URL(folder, repo), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .map((file) => `${folder}/${file}`),
  );
  const pages = ["apps/playground", "apps/writer"].flatMap((folder) =>
    readdirSync(new URL(folder, repo))
      .filter((file) => file.endsWith(".html"))
      .map((file) => `${folder}/${file}`),
  );
  const read = (file: string) => readFileSync(new URL(file, repo), "utf8");

  test("nothing reads the system's preference: every colour follows the page's color-scheme", () => {
    expect(sources.length).toBeGreaterThan(20);
    expect(pages.length).toBeGreaterThan(5);
    const files = ["packages/elements/styles.css", "packages/elements/demo/demo.css", ...sources, ...pages];
    expect(files.filter((file) => read(file).includes("prefers-color-scheme"))).toEqual([]);
  });

  test("no element declares both schemes itself, which would follow the system on a page that doesn't", () => {
    expect(css).not.toMatch(/color-scheme:\s*light dark/);
    expect(sources.filter((file) => /color-scheme:\s*light dark/.test(read(file)))).toEqual([]);
  });

  test("every colour token has a light and a dark value", () => {
    const roots = rules().filter(({ selector }) => selector.endsWith(":root")).map(({ body }) => body).join("");
    for (const [, name, value] of roots.matchAll(/(--molat-[\w-]+):\s*([^;]+);/g)) {
      if (/#|rgb\(/.test(value!)) expect(value!.replace(/light-dark\((?:[^()]|\([^()]*\))*\)/g, ""), name).not.toMatch(/#|rgb\(/);
    }
  });

  test("text on the default surface keeps 4.5:1 contrast in both schemes", () => {
    const body = tokens();
    const token = (name: string, scheme: "light" | "dark") => parsePaint(resolveLightDark(new RegExp(`--molat-${name}:\\s*([^;]+);`).exec(body)![1]!, scheme)).color;
    for (const scheme of ["light", "dark"] as const) {
      for (const [text, surface] of [["text", "surface"], ["text-muted", "surface"], ["danger", "surface"], ["tooltip-text", "tooltip-bg"]] as const) {
        expect(contrast(token(text, scheme), token(surface, scheme)), `${scheme} ${text}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
