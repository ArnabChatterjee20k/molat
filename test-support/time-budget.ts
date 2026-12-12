// How long a worst-case input test may take, in milliseconds. CI machines are quieter than the
// shared local machine, so the local budget is looser. MOLAT_TIME_BUDGET_MS overrides both.
export function timeBudgetMs(): number {
  const configured = Number(process.env.MOLAT_TIME_BUDGET_MS);
  if (Number.isInteger(configured) && configured > 0) return configured;
  return process.env.CI ? 500 : 2000;
}
