import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import type { ReviewParams } from "@/lib/curator/review";

const dir = mkdtempSync(join(tmpdir(), "requested-review-"));
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" });
Object.assign(process.env, { DATABASE_PATH: join(dir, "db"), CURATOR_REVIEWER: "llm", GITHUB_APP_ID: "1",
  GITHUB_WEBHOOK_SECRET: "fixture", GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(privateKey).toString("base64"),
  LLM_PROVIDER: "openai", TOKENS_PER_PROJECT_DAY: "6000000", TOKENS_PER_DAY: "16000000" });
delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
delete process.env.PR_REVIEW_TRIGGER;

const { drainReviewCommands } = await import("@/lib/curator/review");
const { POST } = await import("@/app/api/github/webhook/route");
const { getDb } = await import("@/lib/db");
const { runContextReview } = await import("@/lib/curator/context-review");
const { admitPipelineDailyCall, parkPipelineBudget } = await import("@/lib/curator/pipeline-job");
const { requestedReviewLimit, startRequestedModel } = await import("@/lib/curator/requested-review");
const { diffSources } = await import("@/lib/curator/pr-full-diff");
const { runJob } = await import("@/lib/curator/worker");
const store = await import("@/lib/curator/store");
const db = getDb();
const projectId = store.createProjectManual("org", "project");
const repo = { name: "project", owner: { login: "org" }, default_branch: "main" };
const base = "a".repeat(40), initial = "b".repeat(40), updated = "c".repeat(40), landing = "d".repeat(40);
const pr = (number: number, head: string, merged = false, merge = landing) => ({ number, state: merged ? "closed" : "open",
  merged, draft: false, commits: 1, title: "fixture", body: "", user: { login: "student" }, author_association: "MEMBER",
  head: { sha: head, ref: "feature" }, base: { sha: base, ref: "main", repo }, merge_commit_sha: merged ? merge : null });
const live = new Map<number, ReturnType<typeof pr>>();
const realFetch = globalThis.fetch;
let outage = false;
globalThis.fetch = async input => {
  const { pathname } = new URL(String(input));
  if (pathname.endsWith("/access_tokens")) return Response.json({ token: "fixture", expires_at: "2099-01-01" });
  if (pathname.endsWith("/collaborators")) return Response.json([{ login: "student" }]);
  if (pathname.includes("/compare/")) return Response.json({ merge_base_commit: { sha: base }, status: "ahead", files: [] });
  if (pathname.includes("/git/commits/")) return Response.json({ parents: [{ sha: base }] });
  if (pathname.endsWith("/files")) return Response.json([]);
  const number = Number(pathname.match(/\/pulls\/(\d+)$/)?.[1]);
  if (number === 404) return new Response("Not found", { status: 404 });
  if (outage && live.has(number)) return new Response("Unavailable", { status: 503 });
  if (live.has(number)) return Response.json(live.get(number));
  throw new Error("Unexpected request " + pathname);
};

async function webhook(event: string, detail: object) {
  const body = JSON.stringify({ repository: repo, installation: { id: 1 }, ...detail });
  const signature = createHmac("sha256", "fixture").update(body).digest("hex");
  const response = await POST(new Request("http://localhost/api/github/webhook", { method: "POST", body,
    headers: { "x-github-event": event, "x-hub-signature-256": "sha256=" + signature } }));
  assert.equal(response.status, 200);
}
async function change(action: string, value: ReturnType<typeof pr>) {
  live.set(value.number, value);
  await webhook("pull_request", { action, pull_request: value });
}
async function request(number: number, comment: number, body = "/review") {
  await webhook("issue_comment", { action: "created", issue: { number, pull_request: {} }, sender: { type: "User" },
    comment: { id: comment, body, user: { login: "student" }, author_association: "MEMBER" } });
  await drainReviewCommands();
}
const jobs = (number: number) => db.prepare(`SELECT j.id,j.status,j.payload FROM review_jobs j JOIN pull_requests p ON p.id=j.pull_request_id
  WHERE p.project_id=? AND p.number=? AND j.kind='commit' ORDER BY j.id`).all(projectId, number);
const prId = (number: number) => Number(db.prepare("SELECT id FROM pull_requests WHERE project_id=? AND number=?").get(projectId, number)?.id);
const payload = (job: ReturnType<typeof jobs>[number]) => JSON.parse(String(job.payload)) as ReviewParams;
const ready = () => store.listDueJobs(10).find(job => job.kind === "commit");

try {
  await change("opened", pr(1, initial));
  await change("synchronize", pr(1, updated));
  await request(1, 100, "Подскажите, когда писать /review?");
  assert.equal(jobs(1).length, 0, "opening and updating a PR do not queue paid reviews");
  outage = true;
  await request(1, 101);
  assert.equal(jobs(1).length, 0);
  assert.equal(db.prepare("SELECT attempts FROM pending_review_commands WHERE comment_id=101").get()?.attempts, 1);
  outage = false;
  db.exec("UPDATE pending_review_commands SET retry_at=datetime('now')");
  await drainReviewCommands();
  assert.equal(jobs(1).length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pending_review_commands").get()?.n, 0);
  await request(1, 101);
  await request(1, 102);
  const advanced = pr(1, updated);
  advanced.base.sha = landing;
  await change("synchronize", advanced);
  await request(1, 104);
  assert.equal(jobs(1).length, 1, "duplicate command and duplicate version reuse one job");
  assert.equal(db.prepare("SELECT count(*) AS n FROM student_responses").get()?.n, 0, "command is separate from student replies");
  const job = ready()!;
  const frozen = job.payload as ReviewParams;
  assert.equal(frozen.snapshot?.head, updated);
  assert.ok(store.markJobRunning(job.id));

  // The fake provider emits a real model message through the context pipeline while the signed webhook updates the PR.
  const faux = fauxProvider(), models = createModels();
  models.setProvider(faux.provider);
  let newHead: Promise<void> | undefined;
  faux.setResponses(Array.from({ length: 8 }, () => () => {
    newHead ??= change("synchronize", pr(1, initial));
    return fauxAssistantMessage(fauxText(JSON.stringify({ summary: "Pinned snapshot checked", changes: "test", unresolved: [], refresh_overview: null, findings: [] })));
  }));
  const changes = [{ oldMode: "100644", newMode: "100644", oldBlob: base, newBlob: updated, oldPath: "a.ts", newPath: "a.ts", status: "M" }];
  const sources = diffSources(Buffer.from("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n"), changes, "requested");
  const result = await runContextReview(frozen, job.prId, job.id, {}, {
    targets: { primary: { provider: "fixture", model: faux.getModel(), stream: models.streamSimple.bind(models), contextTokens: 24000 },
      fallback: undefined, maxTokens: 950000, timeoutMs: 20000, useModelOutputLimit: false },
    withRepository: async (params, consume) => {
      assert.equal(params.snapshot?.head, updated);
      return consume({ ...params.snapshot!, changes, sources, readFile: async () => null });
    },
  });
  await newHead;
  assert.ok(payload(jobs(1)[0]).requestStartedAt, "the quota records the first model call");
  assert.equal(result.outcome, "ok");
  assert.equal(result.newerCommit, true);
  assert.equal(store.getPullRequest(job.prId)?.headSha, initial);
  store.setJobPublishedAnalysis(job.id, result.analysisId, result.comment);
  store.finishJob(job.id, "done");

  await request(1, 103);
  await change("synchronize", pr(1, updated));
  assert.equal(jobs(1).at(-1)?.status, "superseded", "a request that never reached the model may be superseded");
  await change("synchronize", pr(1, initial));
  for (let attempt = 0; attempt < 4; attempt++) {
    const next = String(attempt + 1).repeat(40);
    await change("synchronize", pr(1, next));
    await request(1, 110 + attempt);
    const current = ready()!;
    assert.ok(store.markJobRunning(current.id));
    startRequestedModel(current.id);
    startRequestedModel(current.id);
    store.finishJob(current.id, "failed");
  }
  assert.ok(requestedReviewLimit(prId(1)));
  const count = jobs(1).length;
  await request(1, 115);
  assert.equal(jobs(1).length, count);
  assert.ok(db.prepare("SELECT 1 FROM review_notifications WHERE effect_key='request:115' AND json_extract(payload,'$.status.phase')='limit'").get());

  await change("closed", pr(1, updated, true, updated));
  await change("closed", pr(1, updated, true, updated));
  const postMerge = jobs(1).filter(row => payload(row).requestKind === "merge");
  assert.equal(postMerge.length, 1, "merge bypasses the manual count and deduplicates redelivery");
  assert.equal(payload(postMerge[0]).mergedCommitSha, updated);
  assert.equal(ready()?.id, postMerge[0].id);
  store.finishJob(Number(postMerge[0].id), "done");

  await change("opened", pr(2, initial));
  await request(2, 201);
  const cover = jobs(2)[0];
  await change("closed", pr(2, initial, true, initial));
  const fallback = jobs(2)[1];
  assert.equal(payload(fallback).coveredByJobId, cover.id);
  assert.equal(ready()?.id, cover.id, "a compatible queued review gets first chance");
  store.finishJob(Number(cover.id), "failed");
  assert.equal(ready()?.id, fallback.id, "failed coverage lets the durable post-merge fallback run");
  await runJob(ready()!, { runCommit: async job => assert.equal(job.id, fallback.id),
    runOverview: async () => {}, concludeUnreviewed: async () => {}, concludePublished: async () => {}, reportFailure: async () => {} });
  assert.equal(jobs(2).at(-1)?.status, "done");

  await change("opened", pr(3, initial));
  await request(3, 301);
  const manual = ready()!;
  process.env.TOKENS_PER_PROJECT_DAY = "40000";
  assert.throws(() => admitPipelineDailyCall(manual.id, 31000), /daily_capacity/);
  admitPipelineDailyCall(manual.id, 25000);
  parkPipelineBudget(manual.id, projectId, { tokens: 25000, ignoreProject: false });
  assert.ok(db.prepare("SELECT 1 FROM review_notifications WHERE effect_key=? AND json_extract(payload,'$.status.phase')='budget'")
    .get(`request-job:${manual.id}`));
  assert.equal(ready(), undefined);
  await change("closed", pr(3, initial, true, initial));
  assert.equal(ready()?.id, manual.id, "a matching manual review can use the merge reserve");
  admitPipelineDailyCall(manual.id, 31000);
  await request(404, 40401);
  for (let i=0; i<6; i++) {
    db.exec("UPDATE pending_review_commands SET retry_at=datetime('now') WHERE retry_at IS NOT NULL");
    await drainReviewCommands();
  }
  const rejected = db.prepare("SELECT * FROM pending_review_commands WHERE comment_id=40401").get()!;
  assert.equal(rejected.attempts, 6);
  assert.equal(rejected.retry_at, null);
  assert.match(String(rejected.last_error), /404/);
  assert.equal(jobs(404).length, 0);
  console.log("ok requested reviews: signed commands, pinned started review, cutoff, five starts, merge fallback and budget reserve");
} finally {
  globalThis.fetch = realFetch;
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
