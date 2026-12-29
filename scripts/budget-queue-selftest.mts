/** Real SQLite/worker entry point, with fake repository transports and no model network calls. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import type { ContextReviewDependencies } from "@/lib/curator/context-review";
const directory = await mkdtemp(join(tmpdir(), "budget-queue-"));
Object.assign(process.env, { DATABASE_PATH: join(directory, "test.db"), REVIEW_MODE: "context",
  TOKENS_PER_DAY: "1000", TOKENS_PER_PROJECT_DAY: "800" });
globalThis.fetch = async () => { throw new Error("Unmocked network call"); };
const { getDb } = await import("@/lib/db");
const store = await import("@/lib/curator/store");
const { runJob } = await import("@/lib/curator/worker");
const { runContextReview } = await import("@/lib/curator/context-review");
const { PipelineWaitError, admitPipelineDailyCall, durablePipelineBudget, loadPipelineJob, parkPipelineBudget, pipelineBudgetWake, wakeAffordablePipelineBudgetJobs } = await import("@/lib/curator/pipeline-job");
const faux = fauxProvider(), models = createModels();
models.setProvider(faux.provider);
const targets = { primary: { provider: "fixture", model: faux.getModel(), stream: models.streamSimple.bind(models), contextTokens: 128000 },
  fallback: undefined, useModelOutputLimit: false, maxTokens: 950000, timeoutMs: 60000 };
const db = getDb(), project = store.createProjectManual("org", "repo"), holderProject = store.createProjectManual("org", "other");
const sha = "a".repeat(40);
const deps = { runOverview: async () => {}, concludeUnreviewed: async () => {}, concludePublished: async () => {}, reportFailure: async () => {} };

function createJob(projectId: number, number: number) {
  const prId = store.upsertPullRequest(projectId, number, { headSha: sha, state: "open" });
  const params = { owner: "org", repo: "repo", prNumber: number, headSha: sha, installationId: 1 };
  const { jobId } = store.enqueueCommitJob({ prId, headSha: sha, payload: { ...params, reviewMode: "context" }, delayMs: 0, deadlineMs: 3600000 });
  assert.ok(jobId);
  return { prId, jobId, params };
}
function due(id: number) {
  const job = store.listDueJobs(100).find(j => j.id === id);
  assert.ok(job);
  return job;
}
const call = (id: string, reservedTokens: number) => ({ id, phase: "research" as const, model: "fixture", provider: "fixture",
  startedAt: Date.now(), inputTokens: 0, outputTokens: 0, usageSource: "unknown" as const, status: "started" as const, reservedTokens });
try {
  process.env.OVERVIEW_TOKENS_PER_RUN = "100000";
  process.env.TOKENS_PER_DAY = "100000";
  process.env.TOKENS_PER_PROJECT_DAY = "99999";
  store.enqueueOverviewJob(project, { reason: "initial" }, false);
  const overview = store.listDueJobs(1)[0];
  const workerDeps = { ...deps, runCommit: async () => assert.fail() };
  await runJob(overview, workerDeps);
  assert.equal(store.getJobAttempts(overview.id).model, 0, "one token short must wait");
  process.env.TOKENS_PER_PROJECT_DAY = "100000";
  db.prepare("UPDATE review_jobs SET run_after=datetime('now') WHERE id=?").run(overview.id);
  await runJob(due(overview.id), workerDeps);
  assert.equal(store.getJobAttempts(overview.id).model, 1, "an overview may use the exact remaining allowance");
  db.exec("SAVEPOINT interrupted");
  const checkpoint = { spent: 0, budget: { unknownTokens: 10000, calls: [
    { ...call("unknown", 10000), status: "unknown" }, call("pending", 20000),
  ] } };
  store.enqueueOverviewJob(project, { reason: "initial", checkpoint }, true);
  const interrupted = store.listDueJobs(1)[0];
  await runJob(interrupted, workerDeps);
  assert.equal(store.getJobAttempts(interrupted.id).model, 1, "previous reservations leave 70000 for recovery");
  db.exec("ROLLBACK TO interrupted; RELEASE interrupted");
  delete process.env.OVERVIEW_TOKENS_PER_RUN;
  process.env.TOKENS_PER_DAY = "1000";
  process.env.TOKENS_PER_PROJECT_DAY = "800";

  const holder = createJob(holderProject, 1);
  assert.ok(store.markJobRunning(holder.jobId));
  const other = durablePipelineBudget(holder.jobId, 100000, 60000).budget;
  const quote = call("active", 800);
  other.recordCall(quote);
  const review = createJob(project, 2);
  let entries = 0;
  const withRepository: ContextReviewDependencies["withRepository"] = async (_params, _consume, budget) => {
    assert.ok(budget);
    const paid = call("first", 120);
    if (++entries === 1) {
      budget.recordCall(paid);
      budget.charge({ input: 100, output: 0 }, { ...paid, inputTokens: 100, status: "succeeded", usageSource: "reported" });
      db.prepare(`INSERT INTO context_pipeline_parts(scope, part_id, request_hash, response_json, job_id)
        VALUES ('fixture', 'pr-agent:1', 'hash', '{}', ?)`).run(review.jobId);
    }
    budget.recordCall(call("second", 500));
    throw new Error("Test reached model admission");
  };
  const worker = { ...deps, runCommit: async () => {
    await runContextReview(review.params, review.prId, review.jobId, {}, { targets, withRepository });
  } };
  await runJob(due(review.jobId), worker);
  assert.equal(loadPipelineJob(review.jobId).budgetRequest?.tokens, 500);
  assert.equal(store.listUnreviewedPrs(project)[0]?.note, "budget-wait");
  assert.equal(store.listProjectAnalyses(project).length, 0);
  assert.equal(store.latestCommitAnalysis(review.prId, sha), null);
  assert.equal(store.latestCommitAnalysisOutcome(review.prId, sha), null);
  assert.deepEqual({ ...store.usageByKind(7, undefined, project).find(x => x.kind === "commit") },
    { kind: "commit", runs: 0, failures: 0, tokens: 100 });
  assert.equal(store.getJobAttempts(review.jobId).model, 1);
  assert.equal(wakeAffordablePipelineBudgetJobs(), 0);
  parkPipelineBudget(review.jobId, project, { tokens: 1, ignoreProject: false });
  assert.equal(loadPipelineJob(review.jobId).budgetRequest?.tokens, 500, "coarse preflight keeps exact quote");
  db.prepare("UPDATE review_jobs SET run_after=datetime('now') WHERE id=?").run(review.jobId);
  await runJob(due(review.jobId), worker);
  assert.equal(entries, 1);
  assert.equal(store.getJobAttempts(review.jobId).model, 1, "insufficient quote cannot increment attempts");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM analyses WHERE pull_request_id=?").get(review.prId)?.n, 1);
  other.charge({ input: 30, output: 0 }, { ...quote, inputTokens: 30, status: "succeeded", usageSource: "reported" });
  assert.equal(wakeAffordablePipelineBudgetJobs(), 1, "early reservation settlement makes parked job eligible");
  assert.equal(entries, 1, "recheck does not execute review");
  await runJob(due(review.jobId), { ...deps, runCommit: async job => {
    assert.equal(loadPipelineJob(job.id).budget?.spent.input, 100);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM context_pipeline_parts WHERE job_id=?").get(job.id)?.n, 1);
  } });
  assert.equal(store.getJobAttempts(review.jobId).model, 2);

  const timing = store.createProjectManual("org", "timing");
  const timingPr = store.upsertPullRequest(timing, 1, { headSha: sha, state: "open" });
  const now = Math.floor(Date.now() / 1000);
  for (const age of [86000, 85000]) {
    const id = store.recordAnalysis({ prId: timingPr, headSha: sha, trigger: "commit", outcome: "ok", tokensIn: 100 });
    db.prepare("UPDATE analyses SET created_at=datetime(?, 'unixepoch') WHERE id=?").run(now - age, id);
  }
  process.env.TOKENS_PER_PROJECT_DAY = "200";
  assert.equal(pipelineBudgetWake(timing, 50, false, now), now + 400);
  assert.equal(pipelineBudgetWake(timing, 150, false, now), now + 1400);
  const reset = now - 30;
  process.env.TOKENS_BUDGET_RESET_AT = String(reset);
  const reserved = createJob(timing, 2);
  assert.ok(store.markJobRunning(reserved.jobId));
  durablePipelineBudget(reserved.jobId, 100000, 60000).budget.recordCall({ ...call("cross-reset", 80), startedAt: (reset - 1) * 1000 });
  store.recordAnalysis({ prId: timingPr, headSha: sha, trigger: "commit", outcome: "ok", tokensIn: 40 });
  assert.equal(store.recentTokens(timing, now), 40, "the quota excludes the settled pre-reset spend");
  assert.equal(store.usageByKind(7, undefined, timing).find(x => x.kind === "commit")?.tokens, 240, "historical spend is preserved");
  assert.doesNotThrow(() => admitPipelineDailyCall(reserved.jobId, 80));
  assert.throws(() => admitPipelineDailyCall(reserved.jobId, 81), /daily_tokens/, "a pre-reset active reservation still counts");
  assert.equal(store.recentTokens(timing, now + 86401), 0, "the reset ages out naturally");
  delete process.env.TOKENS_BUDGET_RESET_AT;
  delete process.env.TOKENS_PER_PROJECT_DAY;

  const displayProject = store.createProjectManual("org", "display-reset");
  const displayPr = store.upsertPullRequest(displayProject, 1, { headSha: sha, state: "open" });
  const startOfDay = Number(db.prepare("select unixepoch('now','localtime','start of day','utc') as midnight").get()?.midnight);
  for (const [seconds, tokens] of [[-60, 10], [10, 20], [40, 30]]) {
    const id = store.recordAnalysis({ prId: displayPr, headSha: sha, trigger: "commit", outcome: "ok", tokensIn: tokens });
    db.prepare("update analyses set created_at=datetime(?, 'unixepoch') where id=?").run(startOfDay + seconds, id);
  }
  const viewReset = startOfDay + 30;
  assert.deepEqual(store.usageByDay(7, undefined, displayProject, viewReset).map(day => day.commit), [10, 30]);
  assert.equal(store.usageByKind(7, undefined, displayProject, viewReset).find(row => row.kind === "commit")?.tokens, 40);
  assert.equal(store.usageByProject(7, undefined, viewReset).find(row => row.id === displayProject)?.tokens, 40);
  assert.equal(store.usageByKind(7, undefined, displayProject).find(row => row.kind === "commit")?.tokens, 60);

  const technical = createJob(project, 3);
  for (let i = 0; i < 3; i++) {
    db.prepare("UPDATE review_jobs SET run_after=datetime('now') WHERE id=?").run(technical.jobId);
    await runJob(due(technical.jobId), { ...deps, runCommit: async () => { throw new PipelineWaitError("process_failure", "retryable"); } });
  }
  assert.equal(db.prepare("SELECT status FROM review_jobs WHERE id=?").get(technical.jobId)?.status, "failed");
  assert.equal(loadPipelineJob(technical.jobId).technicalAttempts, 3);
  console.log("ok budget queue: billed once, no false errors, expiry projection, early wake, checkpoints and finite technical retries");
} finally { db.close(); await rm(directory, { recursive: true, force: true }); }
