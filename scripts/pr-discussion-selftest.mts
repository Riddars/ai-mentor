/** Offline acceptance: real SQLite, signed webhook, mocked GitHub, no model. */
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "curator-pr-discussion-"));
const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" });
Object.assign(process.env, {
  DATABASE_PATH: join(dir, "test.db"), GITHUB_APP_ID: "1", GITHUB_WEBHOOK_SECRET: "fixture",
  GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(key).toString("base64"), CURATOR_REVIEWER: "llm",
  LLM_PROVIDER: "openai", OPENAI_API_KEY: "fixture", LLM_MODEL: "fixture",
});
delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
const { getDb } = await import("@/lib/db");
const store = await import("@/lib/curator/store");
const { runJob } = await import("@/lib/curator/worker");
const { drainReviewNotifications } = await import("@/lib/curator/notification-outbox");
const { POST } = await import("../app/api/github/webhook/route");
const db = getDb(), project = store.createProjectManual("fixture", "repo");
const repo = { name: "repo", owner: { login: "fixture" } };
const network = globalThis.fetch;
let requests = 0;
globalThis.fetch = async () => { requests++; throw new Error("unexpected network request"); };
const scalar = (sql: string) => db.prepare(sql).get()?.n;
const item = (prId: number, status: string) => Number(db.prepare(
  "INSERT INTO review_jobs(pull_request_id,kind,payload,status) VALUES (?,'comment','{}',?)"
).run(prId, status).lastInsertRowid);
const ack = (prId: number, key: string) => db.prepare(
  "INSERT INTO review_notifications(pull_request_id,effect_key,payload) VALUES (?, ?, ?)"
).run(prId, key, JSON.stringify({ kind: "ack-comment" }));
let id = 0;
async function webhook(event: string, action: string, login: string, type = "User") {
  const who = { login, type };
  const at = new Date(Date.now() + 1000 * (++id)).toISOString();
  const body = JSON.stringify({ action, repository: repo, sender: who, installation: { id: 1 },
    issue: { number: 1, pull_request: {} }, comment: { id, user: who, updated_at: at, body: "PRIVATE-DISCUSSION" } });
  const result = await POST(new Request("http://localhost/api/github/webhook", { method: "POST", body,
    headers: { "x-hub-signature-256": "sha256=" + createHmac("sha256", "fixture").update(body).digest("hex"),
      "x-github-event": event, "x-github-delivery": "discussion-" + id } }));
  assert.equal(result.status, 200);
  return at;
}
try {
  const pr = store.upsertPullRequest(project, 1, { state: "open", headSha: "unchanged" });
  for (const login of ["student", "supervisor"]) {
    for (const action of ["created", "edited", "deleted"]) {
      const at = await webhook("issue_comment", action, login);
      assert.equal(store.projectActivity(project)?.at, at, "discussion just updates activity");
    }
  }
  const humanActivity = store.projectActivity(project);
  await webhook("issue_comment", "created", "curator[bot]", "Bot");
  await webhook("pull_request_review_comment", "created", "student");
  await webhook("pull_request_review", "submitted", "supervisor");
  assert.deepEqual(store.projectActivity(project), humanActivity);
  for (const table of ["student_responses", "review_jobs", "review_notifications", "analyses"]) {
    assert.equal(scalar("SELECT COUNT(*) AS n FROM " + table), 0);
  }

  // Pre-upgrade database: pending (including staged) replies and ACK must not replay.
  const queued = item(pr, "queued"), done = item(pr, "done");
  const history = store.recordAnalysis({ prId: pr, headSha: "unchanged", trigger: "comment", outcome: "ok" });
  store.stageJobPublication(queued, history, "answer-old", "old reply");
  ack(pr, "comment:1");
  const stale = store.listDueJobs(10).find(j => j.id === queued)!;
  assert.ok(stale);
  const running = item(pr, "running");
  assert.deepEqual(store.retireLegacyCommentWork(), { jobs: 2, notifications: 1 });
  assert.deepEqual(store.retireLegacyCommentWork(), { jobs: 0, notifications: 0 });
  for (const [k,v] of [[queued, "superseded"], [running, "superseded"], [done, "done"]] as const) {
    assert.equal(db.prepare("SELECT status FROM review_jobs WHERE id=?").get(k)?.status, v);
  }
  // Old work handed directly to the worker and effects encountered by the outbox alone also stay quiet.
  await runJob(stale);
  ack(pr, "comment:2");
  let deliveries = 0;
  await drainReviewNotifications(async () => { deliveries++; });
  assert.equal(deliveries, 0);
  assert.equal(scalar("SELECT COUNT(*) AS n FROM review_notifications WHERE sent_at IS NULL"), 0);
  assert.equal(scalar("SELECT COUNT(*) AS n FROM analyses"), 1);
  assert.equal(requests, 0, "no model, GitHub lookup, or publication for a human comment");
  console.log("ok quiet PR discussion: signed events, historical analysis, upgrade, stale publication and ACKs");
} finally {
  globalThis.fetch = network;
  db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
