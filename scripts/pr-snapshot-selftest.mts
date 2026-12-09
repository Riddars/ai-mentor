import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { captureMergedReviewSnapshot, captureReviewSnapshot, resolveLandingBase, reviewSnapshotCovers } from "@/lib/curator/pr-full-diff";

const sourceHead = "a".repeat(40);
const target = { owner: "org", repo: "project", installationId: 1, prNumber: 5, headSha: sourceHead };
const priorMain = "b".repeat(40);
const landing = "c".repeat(40);
const firstRebased = "d".repeat(40);

const avoidAssociations = async () => { throw new Error("this merge needs no PR attribution"); };
assert.equal(await resolveLandingBase(landing, sourceHead, 5, async () => [priorMain, sourceHead], avoidAssociations), priorMain);
assert.equal(await resolveLandingBase(landing, sourceHead, 1, async () => [priorMain], avoidAssociations), priorMain);

assert.equal(await resolveLandingBase(landing, sourceHead, 5, async () => [priorMain], async sha => sha === landing), priorMain,
  "a squash lands all changes in one commit even if the source PR had several commits");
assert.equal(await resolveLandingBase(landing, sourceHead, 2, async sha => sha === landing ? [firstRebased] : [priorMain],
  async sha => sha !== priorMain), priorMain, "a rebase includes every attributed commit");

await assert.rejects(resolveLandingBase(landing, sourceHead, 2, async () => [priorMain, firstRebased], async () => true),
  /could not be established/, "a different merge parent never proves coverage");
await assert.rejects(resolveLandingBase(landing, sourceHead, 2, async () => [priorMain], async () => false),
  /could not be established/, "an unattributed linear landing is not guessed");
await assert.rejects(resolveLandingBase(landing, sourceHead, 2, async sha => sha === landing ? [firstRebased] : [priorMain],
  async () => true), /exceeds the known merged PR length/, "unrelated history cannot extend the range past the PR commit count");
assert.equal(await reviewSnapshotCovers(target, { base: priorMain, mergeBase: priorMain, head: sourceHead },
  { base: landing, mergeBase: priorMain, head: sourceHead }), true, "same exact diff endpoints need no network comparison");

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" });
Object.assign(process.env, { GITHUB_APP_ID: "1", GITHUB_WEBHOOK_SECRET: "fixture",
  GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(key).toString("base64"), CURATOR_REVIEWER: "llm", LLM_PROVIDER: "openai" });
delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
const realFetch = globalThis.fetch;
globalThis.fetch = async input => {
  const { pathname } = new URL(String(input));
  if (pathname.endsWith("/access_tokens")) return Response.json({ token: "fixture", expires_at: "2099-01-01" });
  if (pathname.endsWith(`/compare/${priorMain}...${sourceHead}`)) return Response.json({ merge_base_commit: { sha: priorMain } });
  if (pathname.endsWith(`/git/commits/${landing}`)) return Response.json({ parents: [{ sha: firstRebased }] });
  if (pathname.endsWith(`/git/commits/${firstRebased}`)) return Response.json({ parents: [{ sha: priorMain }] });
  if (pathname.endsWith(`/${landing}/pulls`) || pathname.endsWith(`/${firstRebased}/pulls`))
    return Response.json([{ number: target.prNumber, merged_at: "2026-12-09T12:00:00Z" }]);
  if (pathname.endsWith(`/${priorMain}/pulls`)) return Response.json([{ number: 4, merged_at: "2026-12-08T12:00:00Z" }]);
  throw new Error("Unexpected request " + pathname);
};
try {
  assert.deepEqual(await captureReviewSnapshot(target, { base: { sha: priorMain }, head: { sha: sourceHead } }),
    { base: priorMain, mergeBase: priorMain, head: sourceHead });
  await assert.rejects(captureReviewSnapshot(target, { base: { sha: priorMain }, head: { sha: landing } }), /superseded/);
  assert.deepEqual(await captureMergedReviewSnapshot(target, { merge_commit_sha: landing, commits: 2 }),
    { base: priorMain, mergeBase: priorMain, head: landing });
} finally {
  globalThis.fetch = realFetch;
}

console.log("ok exact review snapshots: merge, squash, rebase, missing provenance, bounded history and unchanged diff endpoints");
