// How many cases each property test runs: 100 locally, more in CI through MOLAT_PROPERTY_RUNS.
export function propertyRuns(fallback = 100): number {
  const configured = Number(process.env.MOLAT_PROPERTY_RUNS);
  return Number.isInteger(configured) && configured > 0 ? configured : fallback;
}
