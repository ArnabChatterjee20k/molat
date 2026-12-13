// Checks the default stylesheet against the design rules in AGENTS.md.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Every `selector { body }` rule, with nested @media rules flattened. */
function rules(): { selector: string; body: string }[] {
  const found: { selector: string; body: string }[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) found.push({ selector: match[1]!.trim(), body: match[2]! });
  return found;
}

function declarations(property: string): string[] {
  return rules().flatMap(({ body }) =>
    [...body.matchAll(new RegExp(`(?:^|;|\\s)${property}\\s*:\\s*([^;]+)`, "g"))].map((match) => match[1]!.trim()),
  );
}

describe("styles.css", () => {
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

  test("the slash menu never animates", () => {
    const slash = rules().find(({ selector }) => selector === ".molat-slash-menu-content")!;
    expect(slash.body).toMatch(/transition:\s*none/);
    expect(slash.body).toMatch(/animation:\s*none/);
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
    for (const popup of [".molat-bubble-menu-content", ".molat-link-popover-content", ".molat-menu", "[data-slot=\"tooltip-content\"]"]) {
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

  test("review mark text keeps 4.5:1 contrast on the surface, alone and under a comment highlight, in light and dark", () => {
    type Color = [number, number, number];
    const parse = (value: string): { color: Color; alpha: number } => {
      const hex = /^#([0-9a-f]{6})$/.exec(value);
      if (hex) return { color: [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)) as Color, alpha: 1 };
      const rgb = /^rgb\((\d+) (\d+) (\d+)(?: \/ ([\d.]+))?\)$/.exec(value)!;
      return { color: [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])], alpha: rgb[4] === undefined ? 1 : Number(rgb[4]) };
    };
    const over = (top: string, below: Color): Color => {
      const { color, alpha } = parse(top);
      return [0, 1, 2].map((i) => color[i]! * alpha + below[i]! * (1 - alpha)) as Color;
    };
    const luminance = (rgb: Color) => {
      const [r, g, b] = rgb.map((v) => {
        const channel = v / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contrast = (a: Color, b: Color) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi! + 0.05) / (lo! + 0.05);
    };
    const roots = rules().filter(({ selector }) => selector.endsWith(":root"));
    for (const [theme, body] of [["light", roots[0]!.body], ["dark", roots[1]!.body]] as const) {
      const token = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(body)![1]!.trim();
      const surface = parse(token("--molat-surface")).color;
      const underComment = over(token("--molat-comment-background"), surface);
      for (const kind of ["insertion", "deletion"]) {
        const text = token(`--molat-${kind}-color`);
        const tint = token(`--molat-${kind}-background`);
        expect(contrast(parse(text).color, over(tint, surface)), `${theme} ${kind}`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(parse(text).color, over(tint, underComment)), `${theme} ${kind} in a comment`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
