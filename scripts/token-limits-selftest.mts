/** Runtime settings parity between the usage UI and both budget admission paths. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dailyTokenLimits } from "@/lib/curator/token-limits";

const dir = mkdtempSync(join(tmpdir(), "curator-token-limits-"));
process.env.DATABASE_PATH = join(dir, "test.db");
const { getDb } = await import("@/lib/db");
const { createProjectManual, enqueueCommitJob, upsertPullRequest } = await import("@/lib/curator/store");
const { queueSettings } = await import("@/lib/curator/review");
const { admitPipelineDailyCall } = await import("@/lib/curator/pipeline-job");
const db = getDb();
try {
  const project = createProjectManual("fixture", "repo");
  const pr = upsertPullRequest(project, 1, { headSha: "fixture" });
  enqueueCommitJob({ prId: pr, headSha: "fixture", payload: {}, delayMs: 0, deadlineMs: 60000 });
  const job = Number(db.prepare("SELECT id FROM review_jobs").get()?.id);

  delete process.env.TOKENS_PER_DAY;
  delete process.env.TOKENS_PER_PROJECT_DAY;
  assert.deepEqual(dailyTokenLimits(), { dailyTokens: 5_000_000, projectDailyTokens: 1_000_000 });

  process.env.TOKENS_PER_DAY = "16000000";
  process.env.TOKENS_PER_PROJECT_DAY = "6000000";
  assert.deepEqual(dailyTokenLimits(), { dailyTokens: 16_000_000, projectDailyTokens: 6_000_000 });
  assert.equal(queueSettings().dailyTokens, dailyTokenLimits().dailyTokens);
  assert.equal(queueSettings().projectDailyTokens, dailyTokenLimits().projectDailyTokens);
  assert.doesNotThrow(() => admitPipelineDailyCall(job, 6_000_000));
  assert.throws(() => admitPipelineDailyCall(job, 6_000_001), { reason: "daily_capacity" });
  assert.doesNotThrow(() => admitPipelineDailyCall(job, 16_000_000, true));
  assert.throws(() => admitPipelineDailyCall(job, 16_000_001, true), { reason: "daily_capacity" });

  process.env.TOKENS_PER_DAY = "0";
  process.env.TOKENS_PER_PROJECT_DAY = "0";
  assert.deepEqual(dailyTokenLimits(), { dailyTokens: 0, projectDailyTokens: 0 });
  assert.doesNotThrow(() => admitPipelineDailyCall(job, 20_000_000));

  process.env.TOKENS_PER_DAY = "  ";
  process.env.TOKENS_PER_PROJECT_DAY = "not-a-number";
  assert.deepEqual(dailyTokenLimits(), { dailyTokens: 5_000_000, projectDailyTokens: 1_000_000 });
  assert.throws(() => admitPipelineDailyCall(job, 1_000_001), { reason: "daily_capacity" });
  console.log("ok token limits: runtime updates, queue and request admission parity, explicit unlimited and safe defaults");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
