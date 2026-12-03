import { getDb } from "@/lib/db";
import { githubRequest } from "@/lib/github/api";
import { isProjectMember } from "@/lib/github/members";
import { withPrLock } from "./pr-lock";
import { getProject, recordProjectActivity, saveReplyAndEnqueue, upsertPullRequest } from "./store";

type Project = { id: number; owner: string; repo: string };
type GitHubComment = {
  id: number;
  body?: string | null;
  user?: { login?: string; type?: string } | null;
  author_association?: string;
  issue_url: string;
  created_at: string;
  updated_at: string;
};

/** Both trusted inboxes accept created PR comments only; save and job dedup by comment ID. */
export async function intakeStudentComment(
  project: Project, prNumber: number, installationId: number, comment: GitHubComment | null | undefined,
  requireActivation?: string,
): Promise<"saved" | "duplicate" | "ignored"> {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0 ||
      !Number.isSafeInteger(installationId) || installationId <= 0 ||
      !comment || !Number.isSafeInteger(comment.id) || comment.id <= 0 ||
      comment.user?.type === "Bot" || !comment.user?.login) return "ignored";
  if (getDb().prepare("SELECT 1 FROM student_responses WHERE comment_id=?").get(comment.id)) return "duplicate";
  if (!await isProjectMember({ ...project, login: comment.user.login, association: comment.author_association, installationId })) return "ignored";
  const live = getProject(project.id);
  if (live?.status !== "active" || live.owner !== project.owner || live.repo !== project.repo) return "ignored";
  if (requireActivation && !activationMatches(project.id, requireActivation)) return "ignored";
  const inserted = saveReplyAndEnqueue({
    prId: upsertPullRequest(project.id, prNumber), commentId: comment.id, login: comment.user.login,
    body: typeof comment.body === "string" ? comment.body : "",
    payload: { owner: project.owner, repo: project.repo, prNumber, installationId, commentId: comment.id },
  });
  if (inserted && requireActivation) recordProjectActivity(project.id, comment.updated_at);
  return inserted ? "saved" : "duplicate";
}

const PER_PAGE = 100;
const MAX_PAGES = 4;
const SETTLE_MS = 60_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
function activationMatches(id: number, activated: string): boolean {
  return !!getDb().prepare(`SELECT 1 FROM projects WHERE id=? AND status='active'
    AND COALESCE(reply_sync_from, strftime('%Y-%m-%dT%H:%M:%SZ', created_at))=?`).get(id, activated);
}

/** The caller has resolved this repository's installation and obtained its token. */
export async function recoverStudentComments(project: Project, installationId: number, token: string): Promise<void> {
  const db = getDb();
  const mark = db.prepare(`SELECT
    COALESCE(reply_sync_from, strftime('%Y-%m-%dT%H:%M:%SZ', created_at)) AS activated,
    COALESCE(reply_sync_at, strftime('%Y-%m-%dT%H:%M:%SZ', created_at, '-1 second')) AS synced
    FROM projects WHERE id=? AND status='active' AND owner=? AND repo=?`).get(project.id, project.owner, project.repo) as
    { activated: string; synced: string } | undefined;
  if (!mark) return;
  const activated = Date.parse(mark.activated);
  let through = Date.parse(mark.synced);
  const settledThrough = Math.floor((Date.now() - SETTLE_MS) / 1000) * 1000;
  if (!Number.isFinite(activated) || !Number.isFinite(through)) throw new Error("Invalid student reply backfill checkpoint");
  if (through >= settledThrough) return;
  const base = `/repos/${project.owner}/${project.repo}`;
  const issueKind = new Map<number, boolean>();
  const checkpoint = (next: number) => db.prepare(`UPDATE projects SET reply_sync_at=?
    WHERE id=? AND status='active' AND owner=? AND repo=?
    AND COALESCE(reply_sync_from, strftime('%Y-%m-%dT%H:%M:%SZ', created_at))=?
    AND COALESCE(reply_sync_at, ?)< ?`)
    .run(iso(next), project.id, project.owner, project.repo, mark.activated, mark.synced, iso(next));
  let page = 1;
  for (let request = 0; request < MAX_PAGES; request++) {
    const batch = await githubRequest<GitHubComment[]>(
      `${base}/issues/comments?sort=updated&direction=asc&since=${encodeURIComponent(iso(through))}&per_page=${PER_PAGE}&page=${page}`,
      { token },
    );
    let tail = through, exhausted = batch.length < PER_PAGE;
    for (const comment of batch) {
      const updated = Date.parse(comment.updated_at), created = Date.parse(comment.created_at);
      if (!Number.isFinite(updated) || !Number.isFinite(created) || updated < tail) throw new Error("Invalid student reply backfill ordering");
      tail = updated;
      if (updated > settledThrough) { exhausted = true; break; }
      if (updated <= through || created < activated || comment.user?.type === "Bot" || !comment.user?.login) continue;
      const issue = typeof comment.issue_url === "string" && comment.issue_url.startsWith("https://api.github.com/") ?
        new URL(comment.issue_url) : null;
      const prNumber = Number(issue?.pathname.split("/").at(-1));
      if (!issue || !Number.isSafeInteger(prNumber) || prNumber <= 0 ||
          issue.pathname.toLowerCase() !== `${base}/issues/${prNumber}`.toLowerCase()) {
        throw new Error("Invalid student reply backfill repository");
      }
      if (getDb().prepare("SELECT 1 FROM student_responses WHERE comment_id=?").get(comment.id)) continue;
      if (!issueKind.has(prNumber)) {
        const detail = await githubRequest<{ pull_request?: object }>(`${base}/issues/${prNumber}`, { token });
        issueKind.set(prNumber, !!detail.pull_request);
      }
      if (issueKind.get(prNumber)) {
        await withPrLock({ ...project, prNumber }, () => intakeStudentComment(project, prNumber, installationId, comment, mark.activated));
      }
    }
    if (exhausted) { checkpoint(settledThrough); return; }
    // Keep the boundary second eligible on the next query; on a saturated second
    // use GitHub's offset within this sweep, never skip unseen comments to make progress.
    const completeThrough = tail - 1000;
    if (completeThrough > through) {
      checkpoint(completeThrough);
      through = completeThrough;
      page = 1;
    } else {
      page++;
    }
  }
  if (page > 1) console.warn("[queue] student reply backfill reached its per-sweep pagination cap");
}
