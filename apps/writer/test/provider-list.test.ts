import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { providerChoices } from "../src/writer-model.ts";

it("lists every provider in the page itself", () => {
  const page = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const [, list] = /<select id="provider">(.*?)<\/select>/.exec(page)!;
  expect([...list!.matchAll(/<option>(\w+)<\/option>/g)].map(([, name]) => name)).toEqual([...providerChoices]);
});
