/** Real SQLite, queue worker and GitHub client; every HTTP request is mocked. */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "curator-notification-"));
const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
Object.assign(process.env, { DATABASE_PATH: join(folder, "test.db"), CURATOR_REVIEWER: "llm", LLM_PROVIDER: "openai", PR_REVIEW_TRIGGER: "automatic",
  GITHUB_APP_ID: "1", GITHUB_WEBHOOK_SECRET: "fixture", GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(key).toString("base64"),
});
delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;

const { getDb } = await import("@/lib/db");
const store = await import("@/lib/curator/store");
const { acknowledgePullRequest } = await import("@/lib/curator/acknowledgements");
const { drainReviewNotifications } = await import("@/lib/curator/notification-outbox");
const { enqueueRequestedReviewStatus } = await import("@/lib/curator/requested-review-status");
const { startCommitReview } = await import("@/lib/curator/review");
const { backgroundReviewTask, runJob, deliverReviewNotification } = await import("@/lib/curator/worker");
const db = getDb(), project = store.createProjectManual("org", "repo");
const dest = { owner: "org", repo: "repo", prNumber: 1, installationId: 1 };
let failCreate = false, failCheck = true, lostPost = true, closeCalls = 0, ackPulls = 0;
const posted = new Map<string, string[]>();
globalThis.fetch = async (input, init) => {
  const path = new URL(String(input)).pathname;
  if (path.endsWith("/access_tokens")) return Response.json({ token: "fixture", expires_at: "2099-01-01T00:00:00Z" });
  if (path.endsWith("/check-runs") && init?.method === "POST") return failCreate ? Response.json({}, { status: 503 }) : Response.json({ id: 101 });
  if (path.endsWith("/check-runs/101") && init?.method === "PATCH") {
    closeCalls++;
    assert.equal(JSON.parse(String(init.body)).conclusion, "neutral");
    return failCheck ? Response.json({}, { status: 503 }) : Response.json({ id: 101 });
  }
  if (/\/pulls\/\d+$/.test(path)) {
    if (path.endsWith("/pulls/1")) {
      ackPulls++;
      return Response.json({}, { status: 503 });
    }
    return Response.json({ state: "open" });
  }
  if (/\/issues\/\d+\/comments$/.test(path)) {
    const comments = posted.get(path) ?? [];
    if (init?.method !== "POST") return Response.json(comments.map((body, index) => ({ id: index + 1001, body,
      user: { type: "Bot" }, performed_via_github_app: { id: 1 } })));
    comments.push(JSON.parse(String(init.body)).body);
    posted.set(path, comments);
    if (path.endsWith("/issues/2/comments") && lostPost) {
      lostPost = false;
      throw new Error("ACK response lost after GitHub accepted comment");
    }
    return Response.json({ id: comments.length });
  }
  if (path === "/repos/org/repo/issues/comments/1001" && init?.method === "PATCH") {
    posted.get("/repos/org/repo/issues/5/comments")![0] = JSON.parse(String(init.body)).body;
    return Response.json({ id: 1001 });
  }
  throw new Error("Network outside mocks: " + path);
};
const drain = () => drainReviewNotifications(deliverReviewNotification);
const due = () => db.prepare("UPDATE review_notifications SET run_after=unixepoch() WHERE sent_at IS NULL").run();
function pending(effect: string) {
  return db.prepare("SELECT COUNT(*) AS n FROM review_notifications WHERE effect_key=? AND sent_at IS NULL").get(effect)?.n;
}
try {
  assert.equal(await startCommitReview({ ...dest, headSha: "a" }, "webhook"), "queued");
  const extraJobPayload = { ...dest, contextPipeline: { internal: "do not persist" } };
  await acknowledgePullRequest(extraJobPayload);
  await acknowledgePullRequest(dest);
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT payload FROM review_notifications WHERE effect_key='pr'").get()?.payload)),
    { ...dest, kind: "ack-pr" });
  failCreate = true;
  assert.equal(await startCommitReview({ ...dest, headSha: "b" }, "webhook"), "queued");
  assert.equal(pending("pr"), 1);
  assert.equal(pending("check:101"), 1);
  assert.equal(closeCalls, 0, "new review does not wait for old GitHub check");
  assert.equal(ackPulls, 0, "webhook only enqueues ACK");

  await drain();
  assert.equal(closeCalls, 1);
  assert.equal(ackPulls, 1);
  assert.equal(pending("pr"), 1);
  assert.equal(pending("check:101"), 1);
  assert.equal(db.prepare("SELECT status FROM review_jobs WHERE head_sha='a'").get()?.status, "superseded");

  db.prepare("UPDATE review_jobs SET run_after=datetime('now') WHERE head_sha='b'").run();
  const next = store.listDueJobs(1)[0];
  assert.ok(next, "503 during check creation did not cancel review");
  const analysisId = store.recordAnalysis({ prId: next.prId, headSha: "b", trigger: "commit", outcome: "ok" });
  store.stageJobPublication(next.id, analysisId, "fixture-review", "Ready review");
  await runJob(next);
  assert.equal(db.prepare("SELECT status FROM review_jobs WHERE id=?").get(next.id)?.status, "done");
  assert.equal(posted.get("/repos/org/repo/issues/1/comments")?.length, 1);
  assert.equal(ackPulls, 1, "failed ACK does not gate saved report publication");
  failCheck = false;
  due(); await drain();
  assert.equal(closeCalls, 2);
  assert.equal(pending("check:101"), 0);
  assert.equal(pending("pr"), 0);
  assert.equal(ackPulls, 1, "no late 'we started' ACK after review publication");

  await acknowledgePullRequest({ ...dest, prNumber: 2 });
  await drain();
  assert.equal(pending("pr"), 1, "a lost response leaves the ACK pending");
  due(); await drain();
  assert.equal(pending("pr"), 0);
  assert.equal(posted.get("/repos/org/repo/issues/2/comments")?.length, 1, "lost ACK response is deduped by its GitHub marker");

  const legacyPr = store.upsertPullRequest(project, 3, { state: "open" });
  const legacyPayload = JSON.stringify({ ...dest, prNumber: 3, commentId: 205 });
  const insertJob = db.prepare("INSERT INTO review_jobs(pull_request_id, kind, payload, status) VALUES (?,'comment',?,?)");
  const queuedId = insertJob.run(legacyPr, legacyPayload, "queued").lastInsertRowid;
  const completedId = insertJob.run(legacyPr, legacyPayload, "done").lastInsertRowid;
  const stagedAnalysis = store.recordAnalysis({ prId: legacyPr, headSha: "legacy", trigger: "comment", outcome: "ok" });
  store.stageJobPublication(Number(queuedId), stagedAnalysis, "answer-205", "Old reply");
  db.prepare("INSERT INTO review_notifications(pull_request_id, effect_key, payload) VALUES (?, ?, ?)")
    .run(legacyPr, "comment:205", JSON.stringify({ ...JSON.parse(legacyPayload), kind: "ack-comment" }));

  // Capture an active job before the cleanup to exercise the worker's dispatch guard too.
  const legacyJob = store.listDueJobs(20).find(job => job.id === Number(queuedId));
  assert.ok(legacyJob);
  const runningId = insertJob.run(legacyPr, legacyPayload, "running").lastInsertRowid;
  await runJob(legacyJob);
  store.retirePendingCommentJobs();
  await drainReviewNotifications(async () => { assert.fail("legacy ACK must never reach delivery"); });
  assert.equal(pending("comment:205"), 0);
  const status = (id: number | bigint) => db.prepare("SELECT status FROM review_jobs WHERE id=?").get(id)?.status;
  assert.equal(status(queuedId), "superseded");
  assert.equal(status(runningId), "superseded");
  assert.equal(status(completedId), "done");
  assert.equal(posted.has("/repos/org/repo/issues/3/comments"), false, "staged legacy reply was not published");
  const statusPr = store.upsertPullRequest(project, 5, { state: "open" });
  const statusDestination = { ...dest, prNumber: 5 };
  const job = { jobId: 300, headSha: "123456789" };
  const progress = () => posted.get("/repos/org/repo/issues/5/comments") ?? [];
  enqueueRequestedReviewStatus(statusPr, statusDestination, { ...job, phase: "queued" });
  await drain();
  assert.match(progress()[0], /поставлен в очередь/);
  enqueueRequestedReviewStatus(statusPr, statusDestination, { ...job, phase: "budget", retryAt: "2099-12-10 08:41:00" });
  await drainReviewNotifications(async (effect, prId) => {
    enqueueRequestedReviewStatus(statusPr, statusDestination, { ...job, phase: "budget", retryAt: "2099-12-10 08:55:00" });
    await deliverReviewNotification(effect, prId);
  });
  assert.equal(pending("request-job:300"), 1, "a revised retry survives acknowledgement of the old delivery");
  await drain();
  assert.equal(progress().length, 1);
  assert.match(progress()[0], /10 декабря в 11:55 МСК/);
  enqueueRequestedReviewStatus(statusPr, statusDestination, { ...job, phase: "started" });
  await drain();
  assert.match(progress()[0], /1234567.*начался/);
  enqueueRequestedReviewStatus(statusPr, statusDestination, { ...job, phase: "completed" });
  await drain();
  assert.equal(progress().length, 1);
  assert.match(progress()[0], /Разбор завершён/);
  const limit = { phase: "limit" as const, commentId: 301, retryAt: "2099-12-10T11:20:00Z" };
  enqueueRequestedReviewStatus(statusPr, statusDestination, limit);
  enqueueRequestedReviewStatus(statusPr, statusDestination, limit);
  await drain();
  assert.equal(progress().length, 2);
  assert.match(progress()[1], /5 ручных .*10 декабря после 14:20 МСК/);

  delete process.env.PR_REVIEW_TRIGGER;
  await acknowledgePullRequest({ ...dest, prNumber: 4 });
  await drain();
  assert.match(posted.get("/repos/org/repo/issues/4/comments")?.[0] ?? "", /напишите `\/review`.*после слияния/);

  let release!: () => void, sweepCalls = 0, independentCalls = 0;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const slow = backgroundReviewTask("slow mock", 0, async () => { sweepCalls++; await wait; });
  const independent = backgroundReviewTask("independent mock", 0, async () => { independentCalls++; });
  slow(); slow(); independent();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sweepCalls, 1);
  assert.equal(independentCalls, 1, "a stuck GitHub sweep does not block unrelated maintenance");
  release();
  console.log("ok notifications: ACK/check retries, status edits, marker dedup, stale ACK suppression and guarded maintenance");
} finally {
  db.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
}
