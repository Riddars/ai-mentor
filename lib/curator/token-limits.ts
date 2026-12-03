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
