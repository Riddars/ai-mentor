/** Offline acceptance: real SQLite, signed webhook, mocked GitHub, no model. */
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "curator-reply-backfill-"));
const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" });
Object.assign(process.env, {
  DATABASE_PATH: join(dir, "test.db"), GITHUB_APP_ID: "1", GITHUB_WEBHOOK_SECRET: "fixture",
  GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(key).toString("base64"), CURATOR_REVIEWER: "llm",
  LLM_PROVIDER: "openai", OPENAI_API_KEY: "fixture", LLM_MODEL: "fixture",
});
delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
const { getDb } = await import("@/lib/db");
const { createProjectManual, setProjectStatus } = await import("@/lib/curator/store");
const { recoverStudentComments } = await import("@/lib/curator/reply-backfill");
const { POST } = await import("../app/api/github/webhook/route");
const db = getDb();
const project = { id: createProjectManual("fixture", "repo"), owner: "fixture", repo: "repo" };
const base = "/repos/fixture/repo";
const now = Math.floor(Date.now() / 1000) * 1000;
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString().replace(".000Z", "Z");
const cursor = () => db.prepare("SELECT reply_sync_at AS at FROM projects WHERE id=?").get(project.id)?.at;
const comment = (id: number, number: number, seconds: number, overrides = {}) => ({
  id, body: "student reply", issue_url: "https://api.github.com" + base + "/issues/" + number,
  user: { login: "student", type: "User" }, author_association: "MEMBER",
  created_at: ago(seconds), updated_at: ago(seconds), ...overrides,
});
const ids = () => db.prepare("SELECT comment_id AS id FROM student_responses ORDER BY id").all().map(row => row.id);
const jobs = () => db.prepare("SELECT COUNT(*) AS n FROM review_jobs WHERE kind='comment'").get()?.n;
function resetCursor() {
  db.prepare("UPDATE projects SET reply_sync_from=?,reply_sync_at=? WHERE id=?").run(ago(600), ago(601), project.id);
}
async function webhook(item: ReturnType<typeof comment>) {
  const body = JSON.stringify({ action: "created", issue: { number: 1, pull_request: {} }, repository: { owner: { login: "fixture" }, name: "repo" },
    installation: { id: 1 }, sender: item.user, comment: item });
  return POST(new Request("http://localhost/api/github/webhook", { method: "POST", body,
    headers: { "x-hub-signature-256": "sha256=" + createHmac("sha256", "fixture").update(body).digest("hex"),
      "x-github-event": "issue_comment", "x-github-delivery": "reply-" + item.id } }));
}

const originalFetch = globalThis.fetch;
let listCalls = 0, rejectPrTwo = true;
let comments = [
  comment(22, 1, 150), // duplicate of real-time webhook
  comment(21, 1, 160), // lost webhook: recover exactly once
  comment(23, 1, 140, { created_at: ago(700) }), // historical edit
  comment(24, 3, 135), // ordinary Issue, not a PR
  comment(25, 1, 130, { user: { login: "bot[bot]", type: "Bot" } }),
  comment(26, 1, 125, { user: { login: "outsider", type: "User" }, author_association: "NONE" }),
  comment(27, 2, 120), // transient issue lookup failure
  comment(28, 1, 10), // unsettled timestamp
];
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  assert.equal(url.hostname, "api.github.com");
  if (url.pathname === "/app/installations/1/access_tokens") return Response.json({ token: "fixture", expires_at: "2099-01-01" });
  assert.equal((init?.headers as Record<string, string>)?.Authorization, "Bearer fixture");
  if (url.pathname === base + "/issues/comments") {
    listCalls++;
    const since = url.searchParams.get("since")!;
    const page = Number(url.searchParams.get("page")), perPage = Number(url.searchParams.get("per_page"));
    const batch = comments.filter(c => Date.parse(c.updated_at) > Date.parse(since))
      .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.id - b.id)
      .slice((page - 1) * perPage, page * perPage);
    return Response.json(batch);
  }
  if (url.pathname === base + "/collaborators/outsider/permission") return Response.json({ permission: "read" });
  if (url.pathname === base + "/issues/2" && rejectPrTwo) return Response.json({}, { status: 503 });
  if (url.pathname.startsWith(base + "/issues/") && !url.pathname.endsWith("/comments")) {
    return Response.json(url.pathname === base + "/issues/3" ? {} : { pull_request: {} });
  }
  throw new Error("Unexpected GitHub request: " + url.pathname);
};
try {
  resetCursor();
  assert.equal((await webhook(comments[0])).status, 200);
  assert.equal(jobs(), 1);
  await assert.rejects(recoverStudentComments(project, 1, "fixture"), /503/);
  assert.equal(cursor(), ago(601), "failed page must not advance watermark");
  assert.deepEqual(ids(), [21, 22], "eligible replies saved immediately and deduplicated against webhook");
  rejectPrTwo = false;
  await recoverStudentComments(project, 1, "fixture");
  await recoverStudentComments(project, 1, "fixture");
  assert.deepEqual(ids(), [21, 22, 27], "retry recovers remainder without ordinary issues, stale edits, bots or outsiders");
  assert.equal(jobs(), 3);
  assert.ok(Date.parse(String(cursor())) < Date.parse(comments.at(-1)!.updated_at), "unsettled comment remains eligible");

  resetCursor();
  listCalls = 0;
  comments = Array.from({ length: 420 }, (_, i) =>
    comment(1000 + i, 1, 600 - i, { user: { login: "bot[bot]", type: "Bot" } }));
  comments.push(comment(2000, 1, 150));
  await recoverStudentComments(project, 1, "fixture");
  assert.equal(listCalls, 4);
  assert.ok(!ids().includes(2000));
  await recoverStudentComments(project, 1, "fixture");
  assert.ok(ids().includes(2000), "next maintenance sweep resumes the capped pagination");

  setProjectStatus(project.id, "paused");
  const pausedCalls = listCalls;
  await recoverStudentComments(project, 1, "fixture");
  assert.equal(listCalls, pausedCalls);
  setProjectStatus(project.id, "active");
  assert.ok(Date.parse(String(cursor())) >= Date.parse(ago(2)), "paused history is not replayed after resume");
  console.log("ok student replies: signed webhook and recovery share durable dedup, API errors do not skip, capped paging resumes");
} finally {
  globalThis.fetch = originalFetch;
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
