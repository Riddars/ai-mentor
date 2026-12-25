/** Real queue entry point and SQLite checkpoints; ALL external calls are mocked. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, generateKeyPairSync } from "node:crypto";

const directory = await mkdtemp(join(tmpdir(), "map-queue-test-"));
process.env.DATABASE_PATH = join(directory, "test.db");
Object.assign(process.env, { LLM_PROVIDER: "selectel", LLM_MODEL: "fixture", SELECTEL_API_KEY: "fixture", CURATOR_REVIEWER: "llm",
  INITIAL_OVERVIEW_MODE: "parts", INITIAL_MAP_CONTEXT_TOKENS: "16000", GITHUB_APP_ID: "123", GITHUB_WEBHOOK_SECRET: "test",
  GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" })).toString("base64") });
delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
delete process.env.LLM_FALLBACK_PROVIDER;
const { getDb } = await import("@/lib/db");
const { addProjectNotes, enqueueOverviewJob, finishJob, getMemorySha, getProjectNotes, listDueJobs, markJobRunning, upsertProject } = await import("@/lib/curator/store");
const { executeOverviewJob, snapshotBlockedAt } = await import("@/lib/curator/overview");
const files = (Array.from({ length: 8 }, (_, i) => [`file-${i}.ts`, "x".repeat(7000)])).map(([path, text]) => {
  const data = Buffer.from(text);
  return { path, data, sha: createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex") };
});
const notes = "### Суть\nПроект\n### Карта репозитория\nфайлы\n### Путь данных\nнет\n### Сознательные решения\nнет";
let truncated = false;
let calls = 0, successfulFirst = "", replayed = false, interrupt = true;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input)), path = url.pathname;
  if (path.endsWith("/installation")) return Response.json({ id: 7 });
  if (path.endsWith("/access_tokens")) return Response.json({ token: "fixture", expires_at: "2099-01-01T00:00:00Z" });
  if (path.endsWith("/repos/sample/project")) return Response.json({ default_branch: "main" });
  if (path.endsWith("/branches/main")) return Response.json({ commit: { sha: "a".repeat(40) } });
  if (path.includes("/git/trees/")) {
    assert.ok(path.endsWith("a".repeat(40)));
    return Response.json({ truncated, tree: files.map(({ path, data, sha }) => ({ path, sha, type: "blob", mode: "100644", size: data.length })) });
  }
  if (path.includes("/git/blobs/")) {
    const file = files.find(f => path.endsWith(f.sha))!;
    assert.ok(!file.path.endsWith(".csv"));
    return Response.json({ encoding: "base64", content: file.data.toString("base64") });
  }
  if (path.endsWith("/chat/completions")) {
    const body = JSON.parse(String(init?.body)) as { messages: unknown };
    const key = JSON.stringify(body.messages); calls++;
    if (interrupt && calls === 2) throw new Error("simulated interruption");
    if (calls === 1) successfulFirst = key;
    else if (key === successfulFirst) replayed = true;
    return Response.json({ choices: [{ message: { content: JSON.stringify({ summary: "map", findings: [], notes }) }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
  }
  if (path.endsWith("/issues") && init?.method === "POST") return Response.json({ number: 1 });
  if (path.endsWith("/issues/1") && init?.method === "PATCH") return Response.json({});
  if (path.endsWith("/issues/1/lock")) return new Response(null, { status: 204 });
  throw new Error("Unmocked external request " + url.host + path);
};
try {
  const project = upsertProject("sample", "project");
  enqueueOverviewJob(project, { reason: "initial" }, true);
  let job = listDueJobs(1)[0];
  markJobRunning(job.id);
  await assert.rejects(executeOverviewJob({ ...job, attempts: 1 }), { reason: "provider_network", recovery: "retryable" });
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM context_pipeline_parts WHERE part_id NOT LIKE 'map-raw:%'").get()?.n, 1);
  addProjectNotes(project, "human notes must survive", { actor: "supervisor" });
  process.env.INITIAL_OVERVIEW_MODE = "agent"; // A retry must keep the pinned pipeline.
  getDb().prepare("UPDATE review_jobs SET status='queued' WHERE id=?").run(job.id);
  job = listDueJobs(1)[0];
  assert.equal((job.payload as { initialMapMode: string }).initialMapMode, "parts");
  markJobRunning(job.id); interrupt = false;
  const outcome = await executeOverviewJob({ ...job, attempts: 2 });
  assert.equal(outcome.quality, "complete");
  assert.equal(replayed, false, "production retry reuses saved leaf despite checkpoint and new manual notes");
  assert.equal(getProjectNotes(project)?.body, "human notes must survive");
  finishJob(job.id, "done");
  process.env.INITIAL_OVERVIEW_MODE = "parts";
  addProjectNotes(project, "old automatically generated map", {});
  assert.equal(getMemorySha(project), "a".repeat(40), "manual rebuild starts on an already indexed project");
  assert.equal(enqueueOverviewJob(project, { reason: "manual" }, true), "queued");
  const manual = listDueJobs(1)[0];
  const callsBeforeManual = calls;
  markJobRunning(manual.id);
  const rebuilt = await executeOverviewJob({ ...manual, attempts: 1 });
  assert.equal(rebuilt.quality, "complete");
  assert.equal(getDb().prepare("SELECT json_extract(payload,'$.initialMapMode') AS mode FROM review_jobs WHERE id=?").get(manual.id)?.mode, "parts",
    "the ordinary full-overview button rebuilds the map using parts even when notes and memory already exist");
  assert.equal(getProjectNotes(project)?.body, notes);
  assert.ok(calls > callsBeforeManual, "a new manual job reads the current source rather than reusing an older job's answer");
  finishJob(manual.id, "done");
  truncated = true;
  const beforeBlocked = calls;
  assert.equal(enqueueOverviewJob(project, { reason: "gap" }, true), "queued");
  const blocked = listDueJobs(1)[0];
  markJobRunning(blocked.id);
  const stopped = await executeOverviewJob({ ...blocked, attempts: 1 });
  assert.equal(stopped.reason, "incomplete_snapshot");
  finishJob(blocked.id, "failed", stopped.reason);
  assert.equal(calls, beforeBlocked);
  assert.ok(snapshotBlockedAt(project, "a".repeat(40)));
  assert.ok(!snapshotBlockedAt(project, "b".repeat(40)));
  assert.equal(enqueueOverviewJob(project, { reason: "manual" }, true), "queued");
  console.log("ok real overview queue: SQLite checkpoints, stable retry task and mode, no repeated successful leaf, manual notes preserved, existing-project manual map rebuild");
} finally { getDb().close(); await rm(directory, { recursive: true, force: true }); }
