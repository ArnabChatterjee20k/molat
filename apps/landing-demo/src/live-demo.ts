/** The live pieces of the landing page, by their `data-live` name. The editor and its styles load with the first one. */
const pieces: Readonly<Record<string, () => Promise<(piece: HTMLElement) => void>>> = {
  opening: async () => (await import("./mount-opening.ts")).mountOpening,
  people: async () => (await import("./mount-two-people.ts")).mountTwoPeople,
  suggestions: async () => (await import("./mount-suggestions.ts")).mountSuggestions,
  report: async () => (await import("./mount-report.ts")).mountReport,
  ledger: async () => (await import("./mount-ledger.ts")).mountLedger,
  agent: async () => (await import("./mount-agent-edit.ts")).mountAgentEdit,
};

/** Puts the real editor in one piece of the page, in the place of its static text. */
export async function startLivePiece(piece: HTMLElement): Promise<void> {
  const mount = await pieces[piece.dataset.live!]!();
  mount(piece);
}
