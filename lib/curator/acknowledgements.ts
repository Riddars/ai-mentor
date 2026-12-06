import { getDb } from "@/lib/db";
import { getInstallationToken } from "@/lib/github/auth";
import { githubRequest } from "@/lib/github/api";
import { postIssueCommentOnce } from "@/lib/github/comments";
import { getProjectByRepo, isPullRequestAcknowledged, markPullRequestAcknowledged, upsertPullRequest } from "@/lib/curator/store";
import { enqueueReviewNotification, type ReviewNotification } from "./notification-outbox";

type Acknowledgement = Exclude<ReviewNotification, { kind: "check" }>;
type PrDestination = Omit<Extract<Acknowledgement, { kind: "ack-pr" }>, "kind">;
type CommentDestination = Omit<Extract<Acknowledgement, { kind: "ack-comment" }>, "kind">;

export async function acknowledgePullRequest({ owner, repo, installationId, prNumber }: PrDestination): Promise<void> {
  const project = getProjectByRepo(owner, repo);
  if (!project) return;
  const prId = upsertPullRequest(project.id, prNumber);
  if (!isPullRequestAcknowledged(prId)) enqueueReviewNotification(prId, { owner, repo, installationId, prNumber, kind: "ack-pr" });
}

export async function acknowledgeStudentComment({ owner, repo, installationId, prNumber, commentId }: CommentDestination): Promise<void> {
  const project = getProjectByRepo(owner, repo);
  if (!project) return;
  enqueueReviewNotification(upsertPullRequest(project.id, prNumber), { owner, repo, installationId, prNumber, commentId, kind: "ack-comment" });
}

export async function deliverAcknowledgement(effect: Acknowledgement, prId: number): Promise<void> {
  const isPr = effect.kind === "ack-pr";
  const shouldPost = () => {
    if (isPr && isPullRequestAcknowledged(prId)) return false;
    return !getDb().prepare(`SELECT 1 FROM review_jobs
      WHERE pull_request_id=? AND kind=? AND (published_analysis_id IS NOT NULL OR status IN ('done','failed'))
        AND (? IS NULL OR json_extract(payload,'$.commentId')=?) LIMIT 1`)
      .get(prId, isPr ? "commit" : "comment", isPr ? null : effect.commentId, isPr ? null : effect.commentId);
  };
  if (!shouldPost()) return;
  const token = await getInstallationToken(effect.installationId);
  const pr = await githubRequest<{ state: string }>(
    `/repos/${effect.owner}/${effect.repo}/pulls/${effect.prNumber}`, { token },
  );
  // A late opening event must not tell people to wait in an already merged PR.
  if (pr.state !== "open") return;
  const sent = await postIssueCommentOnce({
    ...effect,
    issueNumber: effect.prNumber,
    key: isPr ? `pr-${effect.prNumber}` : `reply-${effect.commentId}`,
    body: isPr
      ? "ИИ-куратор получил pull request и начал проверку. Рекомендуем дождаться результата перед слиянием. Если PR уже будет слит, ревью появится здесь."
      : `ИИ-куратор получил [ваш комментарий](https://github.com/${effect.owner}/${effect.repo}/pull/${effect.prNumber}#issuecomment-${effect.commentId}) и проверит его. Ответ появится в этом PR, даже если его успеют слить.`,
    shouldPost,
  });
  if (sent && isPr) markPullRequestAcknowledged(prId);
}
