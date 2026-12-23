import { UnfurlError, type EmbedData } from "@molat/embeds/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUnfurlRoute, defaultUnfurlLimits, type UnfurlLimits } from "../src/unfurl.ts";

// An office behind one address, played on a virtual clock: people open documents full of links nobody
// has unfurled yet. It is what `maxInProgressPerAddress` was chosen from. To print the numbers for
// several values of it: MOLAT_UNFURL_NUMBERS=1 npx vitest run apps/server/test/unfurl-office.test.ts --reporter=verbose

/** Someone opening a document: who, from where, when, and how many new links it has. */
interface Opening {
  readonly actor: string;
  readonly address: string;
  readonly atMs: number;
  readonly links: number;
}

/** How one link card ended up. */
interface Card {
  readonly actor: string;
  readonly refusals: readonly number[];
  readonly isFilled: boolean;
  readonly waitedMs: number;
}

const office = "203.0.113.1";
const elsewhere = "198.51.100.2";

/** The same draws every run (mulberry32). */
function draws(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Plays `openings` with pages that answer after `pageMs`, and says how every card ended. */
async function play(openings: readonly Opening[], limits: Partial<UnfurlLimits>, pageMs: (draw: number) => number, seed = 1): Promise<Card[]> {
  const random = draws(seed);
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const route = createUnfurlRoute({
    authorize: async (token) => ({ actor: token, access: "read" }),
    isDocumentId: () => true,
    limits: { ...defaultUnfurlLimits, ...limits },
    now: () => Date.now(),
    async fetchEmbed(url): Promise<EmbedData> {
      const ms = pageMs(random());
      await wait(Math.min(ms, 5_000));
      if (ms >= 5_000) throw new UnfurlError("timeout");
      return { provider: "link", id: "", url, title: "A page" };
    },
  });
  /** One card, asking as <molat-embed> does: once more after a 429 or 503, up to 2 s past Retry-After. */
  async function card(opening: Opening, link: number): Promise<Card> {
    await wait(opening.atMs);
    const start = Date.now();
    const refusals: number[] = [];
    const ask = () =>
      route.handle({ method: "GET", url: `/unfurl?doc=d&url=https://example.com/${opening.actor}/${link}`, authorization: `Bearer ${opening.actor}`, address: opening.address });
    let answer = await ask();
    if (answer.status === 429 || answer.status === 503) {
      refusals.push(answer.status);
      await wait(Number(answer.headers["retry-after"]) * 1000 + random() * 2_000);
      answer = await ask();
      if (answer.status === 429 || answer.status === 503) refusals.push(answer.status);
    }
    return { actor: opening.actor, refusals, isFilled: answer.status === 200, waitedMs: Date.now() - start };
  }
  const cards = Promise.all(openings.flatMap((opening) => Array.from({ length: opening.links }, (_, link) => card(opening, link))));
  await vi.advanceTimersByTimeAsync(120_000);
  return cards;
}

/** Most pages answer in 0.3 to 1.5 s; one in twenty never does and runs into the 5 s fetch deadline. */
const usualPages = (draw: number) => (draw < 0.05 ? 5_000 : 300 + ((draw - 0.05) / 0.95) * 1_200);
const slowPages = () => 4_000;

const oneReader: Opening = { actor: "outsider", address: elsewhere, atMs: 1_500, links: 1 };
const people = (count: number, links: number, everyMs: number, address = office): Opening[] =>
  Array.from({ length: count }, (_, n) => ({ actor: `colleague-${n}`, address, atMs: 500 + n * everyMs, links }));

const scenarios: Record<string, { openings: Opening[]; pageMs: (draw: number) => number }> = {
  "one opens 60 links, 9 open 3 each": { openings: [{ actor: "heavy", address: office, atMs: 0, links: 60 }, ...people(9, 3, 300), oneReader], pageMs: usualPages },
  "10 open 20 links each in 5 s": { openings: [...people(10, 20, 500), oneReader], pageMs: usualPages },
  "4 open 60 links each, 6 open 3 each": {
    openings: [...["a", "b", "c", "d"].map((actor, n) => ({ actor, address: office, atMs: n * 250, links: 60 })), ...people(6, 3, 300), oneReader],
    pageMs: usualPages,
  },
  "300 people, one link each": { openings: [...people(300, 1, 3), oneReader], pageMs: usualPages },
  "300 people, one slow link each": { openings: [...people(300, 1, 3), oneReader], pageMs: slowPages },
};

const summary = (cards: readonly Card[]) => {
  const waits = cards.filter((card) => card.isFilled).map((card) => card.waitedMs).sort((a, b) => a - b);
  const at = (share: number) => Math.round((waits[Math.min(waits.length - 1, Math.floor(waits.length * share))] ?? NaN) / 100) / 10;
  return {
    cards: cards.length,
    refusedOnce: cards.filter((card) => card.refusals.length > 0).length,
    refusedTwice: cards.filter((card) => card.refusals.length > 1).length,
    filled: cards.filter((card) => card.isFilled).length,
    medianS: at(0.5),
    p95S: at(0.95),
  };
};

describe("an office behind one address", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Native timeouts don't follow the virtual clock.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
      return controller.signal;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps previews for everyone when four people open 60 new links each and six open a few", async () => {
    const { openings, pageMs } = scenarios["4 open 60 links each, 6 open 3 each"]!;
    const chosen = await play(openings, {}, pageMs);
    // No light user is refused, and a reader elsewhere isn't held up.
    const others = chosen.filter((card) => card.actor.startsWith("colleague") || card.actor === "outsider");
    expect(others.filter((card) => card.refusals.length > 0)).toEqual([]);
    expect(summary(chosen).filled).toBeGreaterThan(chosen.length * 0.85);
    // At 64 the first person to open a document fills the office's share, and most cards stay bare.
    const before = await play(openings, { maxInProgressPerAddress: 64 }, pageMs);
    expect(before.filter((card) => card.actor.startsWith("colleague") && card.refusals.length > 1)).not.toEqual([]);
    expect(summary(before).filled).toBeLessThan(before.length * 0.5);
  });

  it("fills in nearly every card when ten people open 20 new links each at about the same time", async () => {
    const { openings, pageMs } = scenarios["10 open 20 links each in 5 s"]!;
    const cards = await play(openings, {}, pageMs);
    expect(summary(cards).refusedTwice).toBe(0);
    expect(summary(cards).filled).toBeGreaterThan(cards.length * 0.9);
  });

  it("fills in the cards that made way in a full queue, once the crowd has passed", async () => {
    // A small server: two slots and ten places, all ten taken by one reader when ten others arrive.
    const openings = [{ actor: "reader", address: office, atMs: 0, links: 11 }, ...people(10, 1, 5, elsewhere)];
    const cards = await play(openings, { maxConcurrent: 2, maxRunningPerActor: 1, maxQueued: 10 }, usualPages);
    const reader = summary(cards.filter((card) => card.actor === "reader"));
    expect(reader.refusedOnce).toBe(9);
    expect(reader.refusedTwice).toBe(0);
    expect(reader.filled).toBeGreaterThanOrEqual(10);
    expect(cards.filter((card) => card.actor !== "reader" && card.refusals.length > 0)).toEqual([]);
  });

  it.runIf(process.env.MOLAT_UNFURL_NUMBERS)("prints the numbers, as the mean of ten runs", async () => {
    for (const [name, { openings, pageMs }] of Object.entries(scenarios)) {
      const rows: Record<string, unknown> = {};
      for (const cap of [64, 128, 256, 512]) {
        const runs: Card[][] = [];
        for (let seed = 1; seed <= 10; seed++) runs.push(await play(openings, { maxInProgressPerAddress: cap }, pageMs, seed));
        const of = (match: (card: Card) => boolean) => {
          const { cards, refusedOnce, refusedTwice, filled, ...waits } = summary(runs.flat().filter(match));
          return { cards: cards / 10, refusedOnce: refusedOnce / 10, refusedTwice: refusedTwice / 10, filled: filled / 10, ...waits };
        };
        rows[`${cap}: the office`] = of((card) => card.actor !== "outsider");
        if (openings.some((opening) => opening.links === 60)) rows[`${cap}: those with 3 links`] = of((card) => card.actor.startsWith("colleague"));
        rows[`${cap}: a reader elsewhere`] = of((card) => card.actor === "outsider");
      }
      console.log(name);
      console.table(rows);
    }
  }, 60_000);
});
