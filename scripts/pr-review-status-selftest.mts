/** Project-card status uses the durable SQLite schedule, not the GitHub check deadline. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "curator-review-status-"));
process.env.DATABASE_PATH = join(folder, "test.db");
const { getDb } = await import("@/lib/db");
const store = await import("@/lib/curator/store");
const { prReviewStatus } = await import("@/lib/curator/pr-review-status");
const project = store.createProjectManual("org", "repo");
const db = getDb(), now = Date.parse("2026-12-03T11:00:00Z");
const future = "2026-12-03 12:15:00";
function job(prNumber: number, status: import("@/lib/curator/store").JobStatus, note: string | null, at: string, concluded = false) {
  const sha = "a".repeat(39) + prNumber.toString(16);
  const prId = store.upsertPullRequest(project, prNumber, { headSha: sha, state: "open" });
  const queued = store.enqueueCommitJob({ prId, headSha: sha, payload: {}, delayMs: 0, deadlineMs: 60000 });
  assert.ok(queued.jobId);
  db.prepare("UPDATE review_jobs SET status=?, note=?, run_after=?, check_concluded=? WHERE id=?")
    .run(status, note, at, Number(concluded), queued.jobId);
  return { prId, sha, id: queued.jobId };
}
try {
  job(1, "queued", null, future);
  job(2, "queued", "deadline", future, true);
  job(3, "queued", "budget-wait", future);
  job(4, "queued", "pipeline-blocked", future);
  job(5, "running", null, future);
  job(6, "failed", "pipeline-blocked", future);
  job(7, "queued", null, "2026-12-03 10:59:59");
  const publishing = job(8, "queued", null, future);
  const published = store.recordAnalysis({ prId: publishing.prId, headSha: publishing.sha, trigger: "commit", outcome: "ok" });
  store.stageJobPublication(publishing.id, published, "review-8", "answer");
  job(9, "queued", "check-retry", future);
  const completed = job(10, "done", null, future);
  const completedId = store.recordAnalysis({ prId: completed.prId, headSha: completed.sha, trigger: "commit", outcome: "ok" });
  store.setJobPublishedAnalysis(completed.id, completedId, "answer");
  const wrappedUp = job(11, "done", null, future);
  const wrappedUpId = store.recordAnalysis({ prId: wrappedUp.prId, headSha: wrappedUp.sha, trigger: "commit", outcome: "parse_error" });
  store.setJobPublishedAnalysis(wrappedUp.id, wrappedUpId, "no answer");

  const rows = new Map(store.listUnreviewedPrs(project, true).map(row => [row.number, row]));
  assert.deepEqual([...rows.keys()], [1, 2, 3, 4, 5, 6, 7, 8, 9, 11]);
  assert.equal(store.countUnreviewedPrs(project), 4, "dashboard still only counts existing incident types");
  const view = (pr: number, paused = false) => prReviewStatus(rows.get(pr)!, paused, now);
  for (const pr of [1, 2, 3, 8, 9]) {
    assert.equal(view(pr).nextAttempt?.iso, "2026-12-03T12:15:00.000Z");
    assert.match(view(pr).nextAttempt!.text, /15:15 МСК/);
  }
  assert.match(view(2).label, /не успел вовремя/);
  assert.match(view(3).label, /бюджета/);
  assert.match(view(4).label, /настроек/);
  assert.equal(view(5).label, "идёт разбор");
  assert.equal(view(6).label, "разбор не удался");
  assert.equal(view(7).label, "разбор в очереди");
  assert.match(view(8).label, /публикация/);
  assert.match(view(9).label, /проверки GitHub/);
  assert.match(view(11).label, /не удалось разобрать/);
  for (const pr of [4, 5, 6, 7, 11]) assert.equal(view(pr).nextAttempt, undefined);
  assert.equal(view(1, true).nextAttempt, undefined);
  assert.ok(view(8, true).nextAttempt, "publication of a saved result is not paused");
  assert.equal(prReviewStatus({ ...rows.get(1)!, nextRunAt: "invalid" }, false, now).nextAttempt, undefined);
  assert.equal(prReviewStatus(rows.get(1)!, false, Date.parse("2026-12-03T12:15:00Z")).nextAttempt, undefined);
  console.log("ok project review status: actual schedule, current PR visibility, no fabricated ETA");
} finally {
  db.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
}
