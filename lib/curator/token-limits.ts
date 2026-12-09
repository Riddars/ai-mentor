/** Rolling 24-hour caps shared by the queue, request admission and usage UI. */
export function dailyTokenLimits(): { dailyTokens: number; projectDailyTokens: number } {
  const read = (name: string, fallback: number) => {
    const raw = process.env[name]?.trim();
    const limit = Number(raw);
    return raw && Number.isSafeInteger(limit) && limit >= 0 ? limit : fallback;
  };
  return {
    dailyTokens: read("TOKENS_PER_DAY", 5_000_000),
    projectDailyTokens: read("TOKENS_PER_PROJECT_DAY", 1_000_000),
  };
}

/** A one-off cutoff for settled charges. It expires as the 24-hour window catches up. */
export function tokenBudgetWindow(now = Math.floor(Date.now() / 1000)) {
  const reset = Number(process.env.TOKENS_BUDGET_RESET_AT);
  const rollingStart = now - 86400;
  const resetActive = Number.isSafeInteger(reset) && reset > 0 && reset > rollingStart && reset <= now;
  return { start: resetActive ? reset : rollingStart, now, resetActive };
}
