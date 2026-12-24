// Installs the packed packages into new apps outside this repo, and uses them as a person would:
//   npm run check:release                 all four apps
//   npm run check:release -- node vite    only these
// MOLAT_RELEASE_KEEP=1 keeps the apps, to look at one that failed.
// Node and Bun edit a document and import every entry point; Node's app also type-checks them all, as NodeNext and as a
// bundler resolve them, with the packages' own types checked too. Vite and Next.js build a page, which Chromium uses.
import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { readPackages, repoRoot } from "./manifests.ts";
import { packAll, run } from "./pack.ts";

type AppName = "node" | "bun" | "vite" | "next";

const packages = readPackages().map(({ manifest }) => manifest);
const typescript = "^7.1.2";

/** What each app installs from npm, beside Molat. */
const installs: Readonly<Record<AppName, Readonly<Record<string, string>>>> = {
  // React's types, Vue and Svelte, for the typings of the elements in them.
  node: { typescript, "@types/node": "^24.0.0", "@types/react": "^19.2.0", vue: "^3.5.0", svelte: "^5.0.0" },
  bun: { bun: "^1.4.5" },
  vite: { typescript, vite: "^8.0.0" },
  next: { typescript, next: "^16.0.0", react: "^19.2.0", "react-dom": "^19.2.0", "@types/node": "^24.0.0", "@types/react": "^19.2.0" },
};

/** Every entry point an app can import, without the styles. */
const entries = packages.flatMap(({ name, exports }) => Object.entries(exports).filter(([, path]) => path.endsWith(".ts")).map(([entry]) => name + entry.slice(1)));

process.env.NEXT_TELEMETRY_DISABLED = "1";
const root = mkdtempSync(join(tmpdir(), "molat-release-"));

/** Makes the app's folder and installs what it asks for. Every `@molat/*` package it gets is a tarball. */
async function install(name: AppName, tarballs: ReadonlyMap<string, string>): Promise<string> {
  const app = join(root, name);
  cpSync(join(repoRoot, "test-support/release/apps", name === "bun" ? "node" : name), app, { recursive: true });
  const files = Object.fromEntries([...tarballs].map(([packed, path]) => [packed, `file:${path}`]));
  const isServerApp = name === "node" || name === "bun";
  const wanted = isServerApp ? Object.keys(files) : ["@molat/elements", "@molat/engine", "@molat/format", ...(name === "vite" ? ["@molat/charts", "@molat/pdf"] : [])];
  const dependencies = { ...installs[name], ...(isServerApp && { yjs: "^13.6.9" }), ...Object.fromEntries(wanted.map((asked) => [asked, files[asked]])) };
  // Overrides, because the packages aren't on npm: `@molat/engine` asked for by `@molat/view` is a tarball too.
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: `molat-in-${name}`, private: true, type: "module", dependencies, overrides: files }, null, 2));
  if (isServerApp) writeFileSync(join(app, "entries.ts"), `${entries.map((entry, index) => `import * as entry${index} from "${entry}";`).join("\n")}\nconsole.log([${entries.map((_, index) => `entry${index}`).join(", ")}].length, "entry points");\n`);
  await run("npm", ["install", "--no-audit", "--no-fund", "--prefer-offline"], app);
  return app;
}

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/** A message only the reader of TeX has, to tell the script it is in. */
const inTexReader = "isn't supported here.";

/** Scrolls to the equations at the end of the document. What reads them, about 8 KiB, is in none of the `scripts` the page has loaded until then. */
async function showEquations(page: Page, scripts: readonly Promise<string>[]): Promise<void> {
  const hasTexReader = async () => (await Promise.all(scripts)).some((script) => script.includes(inTexReader));
  const blanks = page.locator("molat-editor .molat-math-blank");
  if ((await blanks.count()) !== 2) throw new Error("The equations below the screen aren't left blank.");
  if (await hasTexReader()) throw new Error("The page loads what reads equations before one is near.");
  await blanks.last().scrollIntoViewIfNeeded();
  await page.locator("molat-editor math msup").waitFor();
  await page.locator("molat-editor math mfrac").waitFor();
  if (!(await hasTexReader())) throw new Error("The equations are drawn, but no script holds what reads them: the check above finds nothing.");
  await page.waitForFunction(() => document.querySelector("#markdown")!.textContent!.trimEnd().endsWith("In a line: $E = mc^2$\n\n$$\n\\frac{1}{2}\n$$"));
}

/** Uses what the Vite app has beside text: a chart, a picture's caption, whose tools load when asked for, and a PDF. */
async function useBlocksAndPdf(page: Page): Promise<void> {
  await page.locator("molat-chart svg").first().waitFor();
  await page.getByRole("img", { name: "Stripes" }).click();
  await page.keyboard.press("Alt+F10");
  await page.getByRole("menuitem", { name: "Add caption" }).click();
  await page.keyboard.type("Small");
  await page.keyboard.press("Enter");
  await page.locator("figcaption", { hasText: "Small" }).waitFor();
  await page.getByRole("button", { name: "Export PDF" }).click();
  await page.locator("output", { hasText: "%PDF-" }).waitFor();
}

/** Starts the built app and uses its editor in Chromium: typing, bold, colored code, the emoji menu and equations, then `more`. */
async function typeInEditor(app: string, command: string, args: (port: string) => string[], more?: (page: Page) => Promise<void>): Promise<void> {
  const port = String(await freePort());
  const server: ChildProcess = spawn(process.execPath, [join(app, "node_modules", command), ...args(port)], { cwd: app, stdio: "ignore" });
  // The machine's own Chromium when it has one Playwright didn't download, else Chrome.
  const executablePath = ["/opt/pw-browsers/chromium", chromium.executablePath()].find((path) => existsSync(path));
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
  try {
    const url = `http://127.0.0.1:${port}/`;
    for (let tries = 0; !(await fetch(url).then((response) => response.ok, () => false)); tries++) {
      if (tries > 100) throw new Error(`${app} didn't answer at ${url}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => ["error", "warning"].includes(message.type()) && problems.push(message.text()));
    const scripts: Promise<string>[] = [];
    page.on("response", (response) => response.request().resourceType() === "script" && scripts.push(response.text().catch(() => "")));
    await page.goto(url);
    await page.getByRole("textbox", { name: "Notes" }).getByText("Hello").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" world");
    await page.keyboard.press("Shift+Control+ArrowLeft");
    await page.getByRole("button", { name: "Bold" }).click();
    try {
      const markdownStarts = (text: string) => page.waitForFunction((start) => document.querySelector("#markdown")!.textContent!.startsWith(start), text);
      await markdownStarts("# Notes\n\nHello **world**\n");
      await page.waitForFunction(() => [...CSS.highlights.keys()].some((name) => name.startsWith("molat-code")));
      await page.keyboard.press("ArrowRight");
      await page.keyboard.type(" :smil");
      await page.getByRole("option", { name: "smile" }).first().waitFor();
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => /^# Notes\n\nHello \*\*world.*\p{Emoji_Presentation}/u.test(document.querySelector("#markdown")!.textContent!));
      await showEquations(page, scripts);
      await more?.(page);
    } catch (error) {
      throw new Error(`${error}\nThe document:\n${await page.locator("#markdown").textContent()}\nThe page reported:\n${problems.join("\n")}`);
    }
    if (problems.length > 0) throw new Error(`The page reported:\n${problems.join("\n")}`);
  } finally {
    await browser.close();
    server.kill();
  }
}

const smokes: Readonly<Record<AppName, (app: string) => Promise<unknown>>> = {
  node: async (app) => {
    await Promise.all([run("node", ["index.ts"], app), run("node", ["entries.ts"], app), run("npx", ["tsc"], app), run("npx", ["tsc", "--module", "ESNext", "--moduleResolution", "Bundler"], app)]);
  },
  bun: async (app) => {
    await Promise.all([run("npx", ["bun", "index.ts"], app), run("npx", ["bun", "entries.ts"], app)]);
  },
  vite: async (app) => {
    await Promise.all([run("npx", ["tsc"], app), run("npx", ["vite", "build"], app)]);
    await typeInEditor(app, "vite/bin/vite.js", (port) => ["preview", "--host", "127.0.0.1", "--port", port, "--strictPort"], useBlocksAndPdf);
  },
  next: async (app) => {
    await run("npx", ["next", "build"], app);
    await typeInEditor(app, "next/dist/bin/next", (port) => ["start", "-H", "127.0.0.1", "-p", port]);
  },
};

const asked = process.argv.slice(2) as AppName[];
const names = asked.length > 0 ? asked : (Object.keys(smokes) as AppName[]);
const seconds = () => `${Math.round(performance.now() / 1000)} s`;
try {
  const tarballs = await packAll(join(root, "tarballs"));
  console.log(`packed ${tarballs.size} packages (${seconds()})`);
  const results = await Promise.allSettled(
    names.map(async (name) => {
      await smokes[name](await install(name, tarballs));
      console.log(`${name}: works (${seconds()})`);
    }),
  );
  results.forEach((result, index) => {
    if (result.status === "fulfilled") return;
    process.exitCode = 1;
    console.error(`${names[index]}: ${result.reason instanceof Error ? result.reason.message : result.reason}`);
  });
} finally {
  if (process.env.MOLAT_RELEASE_KEEP) console.log(`kept ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
