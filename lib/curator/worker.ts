import { checkInactiveProjects, notifyPausedPullRequest, retryPauseNotifications } from "@/lib/curator/inactivity";
import { removeStaleAgentDirs } from "@/lib/agent/run";
import { backupDatabase, getDb } from "@/lib/db";
import { parseDbDate } from "@/lib/format";
import { resumedUnknownTokens, type ExecutionBudgetSnapshot } from "@/lib/llm/execution";
import { automaticPrReview, getConfig } from "@/lib/config";
import { githubRequest } from "@/lib/github/api";
import { getInstallationToken, getRepoInstallationId } from "@/lib/github/auth";
import { isProjectMember } from "@/lib/github/members";
import { acknowledgePullRequest, deliverAcknowledgement } from "@/lib/curator/acknowledgements";
import { drainReviewNotifications, enqueueReviewNotification, type ReviewNotification } from "./notification-outbox";
import { enqueueRequestedReviewStatus } from "./requested-review-status";
import { requestedReviewLimit, supersedeUnstartedRequests } from "./requested-review";
import { memoryGap } from "@/lib/curator/memory";
import { recordJobEvent } from "@/lib/curator/diagnostics";
import { blockedPipelineConfiguration, PipelineWaitError, hasSavedPipelineFinal, loadPipelineJob, pipelineDailyLiability, parkPipelineBudget, resumeBudgetWait, countTechnicalPipelineFailure, waitPipelineJob, wakeChangedPipelineJobs, wakeAffordablePipelineBudgetJobs } from "./pipeline-job";
import { executeProjectAuditJob } from "./project-audit";
import { syncProjectFindingsIssues } from "./project-findings-issue";
import { completedAudit } from "./project-audit-store";
import { executeOverviewJob, overviewTokenLimit, snapshotBlockedAt, startOverview, type OverviewPayload } from "@/lib/curator/overview";
import {
  concludeCheck,
  concludeUnreviewedCheck,
  CheckUpdateError,
  executeCommitJob,
  drainReviewCommands,
  handlePullRequestClosed,
  queueSettings,
  reportReviewFailure,
  StaleReviewError,
  startCommitReview,
  type ReviewParams,
} from "@/lib/curator/review";
import {
  finishJob,
  completeMergedSync,
  mergedSyncSince,
  getProject,
  getPullRequest,
  getJobAttempts,
  getJobCheckRun,
  saveReviewResult,
  listAllProjects,
  listDueJobs,
  listOpenPullRequestNumbers,
  listOverdueJobs,
  markCheckConcluded,
  markJobRunning,
  publishedCommitAnalysisOutcome,
  queueProblems,
  queueFailedCheckConclusion,
  recentAnalysesOfProject,
  recentTokens,
  requeueRunningJobs,
  requeueStrayRunningJobs,
  rescheduleJob,
  retirePendingCommentJobs,
  stagedJobPublication,
  type ReviewJob,
} from "@/lib/curator/store";

// Review queue worker. Runs inside the app process (started from instrumentation.ts): a
// tick every few seconds concludes overdue checks, starts due jobs and, less often,
// re-syncs open PRs with GitHub and backs up the database. The side effects are passed
// in as `WorkerDeps` so the queue logic can be exercised without GitHub or a model.

const TICK_MS = 15_000;
const SWEEP_MS = 10 * 60_000;
const FINDINGS_ISSUE_SYNC_MS = 60_000;
const HEARTBEAT_MS = 5 * 60_000;

export interface OverviewJobResult {
  quality: "complete" | "partial" | "invalid" | "failed";
  reason?: string;
  analysisId?: number;
  publication?: "pending" | "delivered" | "superseded";
}

export interface WorkerDeps {
  runCommit(job: ReviewJob, options?: { cacheOnly: boolean }): Promise<void>;
  runAudit?(job: ReviewJob, options?: { cacheOnly: boolean }): Promise<void | OverviewJobResult>;
  runOverview(job: ReviewJob, options?: { cacheOnly: boolean }): Promise<void | OverviewJobResult>;
  concludeUnreviewed(job: ReviewJob, summary: string): Promise<boolean | void>;
  concludePublished(job: ReviewJob, outcome: "ok" | "partial" | "parse_error" | "error" | "stale"): Promise<void>;
  reportFailure(job: ReviewJob): Promise<void>;
}

const realDeps: WorkerDeps = {
  runCommit: async (job, options) => {
    const params = job.payload as ReviewParams;
    void acknowledgePullRequest(params).catch(() => console.warn(`[notifications] failed to queue ACK for job ${job.id}`));
    await executeCommitJob(params, job.prId, job.id, job.attempts, options?.cacheOnly);
  },
  runAudit: (job, options) => executeProjectAuditJob(job, options?.cacheOnly),
  runOverview: (job, options) => executeOverviewJob(job, options?.cacheOnly),
  concludeUnreviewed: (job, summary) =>
    concludeUnreviewedCheck(job.payload as ReviewParams, job.checkRunId as number, summary),
  concludePublished: async (job, outcome) => {
    if (job.checkRunId === null) return;
    const params = job.payload as ReviewParams;
    if (outcome === "ok") await concludeCheck(params, job.checkRunId, "Разбор изменений завершён.");
    else await concludeUnreviewedCheck(params, job.checkRunId, outcome === "partial" ? "Подтверждённые замечания опубликованы в комментарии к PR." : "Не разобрано: ответ модели не удалось разобрать.");
  },
  // A failed overview is already recorded with what it spent; it has no PR to report to.
  reportFailure: async (job) => {
    if (job.kind === "commit") await reportReviewFailure(job.payload as ReviewParams, job.prId, job.id);
  },
};

/** An overview reads the whole project, so a failed one is repeated only once. */
const OVERVIEW_ATTEMPTS = 2;

const NOT_REVIEWED_DEADLINE =
  "Не разобрано: разбор не успел выполниться вовремя. Слияние разрешено, разбор будет " +
  "выполнен позже.";
const NOT_REVIEWED_FAILED =
  "Не разобрано: разбор не удался. Руководитель может перезапустить его из панели.";
const NOT_REVIEWED_LIMIT =
  "Не разобрано: исчерпан дневной лимит разборов проекта. Слияние разрешено, разбор будет " +
  "выполнен, когда лимит обновится.";
const NOT_REVIEWED_PROJECT_TOKENS =
  "Не разобрано: исчерпан дневной бюджет токенов проекта. Слияние разрешено, разбор будет " +
  "выполнен, когда бюджет обновится.";
const NOT_REVIEWED_TOKENS =
  "Не разобрано: исчерпан общий дневной бюджет токенов. Слияние разрешено, разбор будет " +
  "выполнен, когда бюджет обновится.";

/** Conclude checks whose jobs missed the deadline; the jobs keep retrying. */
export async function concludeOverdue(deps: WorkerDeps = realDeps): Promise<void> {
  for (const job of listOverdueJobs()) {
    markProgress();
    try {
      if (await deps.concludeUnreviewed(job, NOT_REVIEWED_DEADLINE) !== false) {
        markCheckConcluded(job.id, "deadline");
      }
    } catch (error) {
      console.error(`[queue] failed to conclude overdue check of job ${job.id}:`, error);
    }
  }
}

/** Conclude the job's check if it is still open; failures are logged, not thrown. */
async function concludeIfOpen(job: ReviewJob, summary: string, deps: WorkerDeps): Promise<boolean> {
  if (job.kind !== "commit" || job.checkRunId === null || job.checkConcluded) return false;
  try {
    return (await deps.concludeUnreviewed(job, summary)) !== false;
  } catch (error) {
    console.error(`[queue] failed to conclude check of job ${job.id}:`, error);
    return false;
  }
}

/**
 * Run one job: pause, daily limits, execution, retries with backoff, final failure. Over a
 * limit there is no review at all: the check is concluded "not reviewed" and the job waits.
 * Budgets are checked before a run, so one run may overshoot by its own budget at most.
 */
export async function runJob(job: ReviewJob, deps: WorkerDeps = realDeps): Promise<void> {
  if (job.kind === "comment") {
    finishJob(job.id, "superseded");
    return;
  }
  const settings = queueSettings();
  const request = job.kind === "commit" ? job.payload as ReviewParams : null;
  const progress = (phase: "completed" | "partial" | "blocked" | "merge-queued" | "superseded" | "merge-failed" | "merge-followup" | "failed") => {
    if (request?.requestKind) enqueueRequestedReviewStatus(job.prId, request, { phase, jobId: job.id, headSha: request.headSha });
  };
  const finishCompleted = () => saveReviewResult(() => {
    const partial = stagedJobPublication(job.id)?.outcome === "partial";
    finishJob(job.id, "done", partial ? "limited" : undefined);
    progress(partial ? "partial" : "completed");
  });
  const finishFailed = (detail: string) => saveReviewResult(() => {
    finishJob(job.id, "failed", detail);
    if (!request?.requestKind) return;
    const followup = getDb().prepare(`SELECT 1 FROM review_jobs WHERE pull_request_id=? AND status IN ('queued','running')
      AND json_extract(payload,'$.requestKind')='merge'`).get(job.prId);
    progress(request.requestKind === "merge" ? "merge-failed" : followup ? "merge-followup" : "failed");
  });
  if (request?.coveredByJobId && publishedCommitAnalysisOutcome(request.coveredByJobId) === "ok" &&
      loadPipelineJob(request.coveredByJobId).reconciled !== false) {
    finishJob(job.id, "superseded");
    return;
  }
  const finishOverview = (result: void | OverviewJobResult) => {
    if (result) {
      recordJobEvent(job.id, { type: "job_finished", ...result });
      finishJob(job.id, result.quality === "failed" || result.quality === "invalid" ? "failed" : "done", result.quality === "complete" ? undefined : result.reason);
    } else finishJob(job.id, "done");
  };
  // A crash after the audit transaction needs no model, GitHub or daily admission.
  if (job.kind === "project_audit" && completedAudit(job.id) !== null) {
    finishJob(job.id, "done");
    return;
  }

  // A prior attempt already published its comment. After a restart or failed GitHub PATCH,
  // finish only the check; never spend tokens or post the same comment again.
  const published = job.kind === "commit"
    ? publishedCommitAnalysisOutcome(job.id)
    : null;
  if (published !== null && (published !== "partial" || (job.payload as { reviewMode?: string }).reviewMode === "context")) {
    try {
      await deps.concludePublished(job, published);
      finishCompleted();
    } catch (error) {
      console.error(`[queue] check update of job ${job.id} failed, retrying:`, error);
      rescheduleJob(job.id, { delayMs: 60_000 }, "check update failed");
    }
    return;
  }

  if (job.kind === "commit" && job.note === "check-retry") {
    if (await concludeIfOpen(job, NOT_REVIEWED_FAILED, deps)) {
      markCheckConcluded(job.id, "deadline");
      finishJob(job.id, "failed", "review failed; check updated");
    } else {
      rescheduleJob(job.id, { delayMs: 60_000 }, "check update failed");
      queueFailedCheckConclusion(job.id);
    }
    return;
  }

  // A saved answer needs only GitHub, regardless of model budgets or a later pause.
  if (stagedJobPublication(job.id)) {
    if (!markJobRunning(job.id, "publication")) return;
    job = { ...job, publicationAttempts: getJobAttempts(job.id).publication };
    try {
      if (job.kind === "commit") await deps.runCommit(job);
      else if (job.kind === "overview") {
        finishOverview(await deps.runOverview(job));
        return;
      }
      else throw new Error("Audit cannot have a GitHub publication");
      finishCompleted();
    } catch (error) {
      console.warn(`[queue] publication of job ${job.id} failed, retrying:`, error);
      if (job.kind === "overview" && (job.publicationAttempts ?? 0) >= 3) finishJob(job.id, "failed", "Обзор сохранён, публикация не удалась");
      else rescheduleJob(job.id, { delayMs: 60_000 }, "publication pending");
    }
    return;
  }

  if (getProject(job.projectId)?.status !== "active") {
    if (request?.requestKind) {
      progress("blocked");
      rescheduleJob(job.id, { delayMs: 60_000 });
      return;
    }
    await concludeIfOpen(job, "Проект на паузе — разбор не выполняется.", deps);
    finishJob(job.id, "superseded", "project paused");
    return;
  }

  const deferCount = (retryAt: string) => saveReviewResult(() => {
    const date = parseDbDate(retryAt) ?? new Date(retryAt);
    const utc = Number.isFinite(date.getTime()) ? new Date(Math.ceil(date.getTime() / 1000) * 1000).toISOString().slice(0, 19).replace("T", " ") : null;
    rescheduleJob(job.id, utc ? { at: utc } : { delayMs: 60 * 60_000 });
    if (request?.requestKind) enqueueRequestedReviewStatus(job.prId, request, {
      phase: "limit-wait", jobId: job.id, headSha: request.headSha, retryAt,
    });
  });
  if (request?.requestKind === "manual" && !request.requestStartedAt) {
    const pr = getPullRequest(job.prId);
    if (pr?.state === "closed" || pr?.headSha !== request.headSha) {
      supersedeUnstartedRequests(job.prId, pr?.state === "closed" ? null : pr?.headSha ?? null);
      return;
    }
    const retryAt = request.coveredMergeSha ? undefined : requestedReviewLimit(job.prId);
    if (retryAt) { deferCount(retryAt); return; }
  }

  if (job.note === "budget-wait" && !resumeBudgetWait(job.id, job.projectId)) {
    parkPipelineBudget(job.id, job.projectId);
    return;
  }
  const recent = recentAnalysesOfProject(job.projectId);
  // An overview starts only with room for its whole run left in the budgets. One a person asked
  // for (button, resume) is not held back by the project's budget, only by the service's.
  const pipeline = job.payload as { reviewMode?: string };
  const contextReview = job.kind === "commit" && (pipeline.reviewMode ?? process.env.REVIEW_MODE) === "context";
  // New calls need a free token. Overviews reserve only what the run can still spend.
  let reserve = 1;
  if (job.kind === "overview") {
    const checkpoint = (job.payload as { checkpoint?: { spent?: number; budget?: ExecutionBudgetSnapshot } }).checkpoint;
    const spent = typeof checkpoint?.spent === "number" && Number.isFinite(checkpoint.spent) ? Math.max(0, checkpoint.spent) : 0;
    try { reserve = Math.max(0, overviewTokenLimit() - spent - resumedUnknownTokens(checkpoint?.budget)); }
    catch {
      if (!markJobRunning(job.id)) return;
      const wait = blockedPipelineConfiguration(job.id);
      waitPipelineJob(job.id, wait, 60000);
      await concludeIfOpen(job, "Разбор ожидает исправления настройки бюджета сервиса.", deps);
      return;
    }
  }
  const asked = job.kind === "overview" && ["manual", "resume"].includes((job.payload as OverviewPayload).reason);
  const overLimit =
    recent.count >= settings.dailyLimit
      ? NOT_REVIEWED_LIMIT
      : !asked && settings.projectDailyTokens > 0 && recentTokens(job.projectId) + pipelineDailyLiability(job.projectId) + reserve > settings.projectDailyTokens
        ? NOT_REVIEWED_PROJECT_TOKENS
        : settings.dailyTokens > 0 && recentTokens(null) + pipelineDailyLiability(null) + reserve > settings.dailyTokens
          ? NOT_REVIEWED_TOKENS
          : null;
  const contextAudit = job.kind === "project_audit";
  const contextOverview = job.kind === "overview" && (job.payload as { initialMapMode?: string }).initialMapMode === "parts";
  const cacheOnly = !!overLimit && (contextReview || contextOverview || contextAudit) && hasSavedPipelineFinal(job.id, contextReview);
  if (overLimit === NOT_REVIEWED_LIMIT && !cacheOnly && request?.requestKind) {
    deferCount(recent.freeAt ?? new Date(Date.now() + 3600000).toISOString());
    return;
  }
  if (overLimit && !cacheOnly && contextReview && overLimit !== NOT_REVIEWED_LIMIT) {
    parkPipelineBudget(job.id, job.projectId, { tokens: reserve, ignoreProject: asked });
    return;
  }
  if (overLimit && !cacheOnly) {
    if (await concludeIfOpen(job, overLimit, deps)) {
      markCheckConcluded(job.id, overLimit === NOT_REVIEWED_LIMIT ? "limit" : "budget");
    }
    const at = overLimit === NOT_REVIEWED_LIMIT ? (recent.freeAt ?? undefined) : undefined;
    rescheduleJob(job.id, { at, delayMs: 60 * 60_000 });
    return;
  }

  if (!markJobRunning(job.id)) return; // replaced meanwhile
  if (request?.coveredByJobId && job.attempts === 0) progress("merge-queued");
  // Overview executors receive the current model attempt, not the stale queued snapshot.
  // PR executors retain their existing previous-attempt convention.
  if (job.kind === "overview") job = { ...job, attempts: getJobAttempts(job.id).model };
  if (job.kind === "overview") recordJobEvent(job.id, { type: "job_started", attempt: job.attempts });
  try {
    if (job.kind === "commit") await deps.runCommit(job, { cacheOnly });
    else if (job.kind === "overview") {
      finishOverview(await deps.runOverview(job, { cacheOnly }));
      return;
    }
    else if (job.kind === "project_audit") {
      finishOverview(await (deps.runAudit ?? realDeps.runAudit!)(job, { cacheOnly }));
      return;
    }
    else throw new Error("Unknown job kind");
    finishCompleted();
  } catch (error) {
    if (error instanceof PipelineWaitError) {
      if (contextReview && error.reason === "daily_tokens") {
        parkPipelineBudget(job.id, job.projectId);
        return;
      }
      recordJobEvent(job.id, { type: "pipeline_wait", reason: error.reason, recovery: error.recovery });
      const technicalAttempts = contextReview && error.recovery === "retryable" ? countTechnicalPipelineFailure(job.id, error.reason) : 0;
      const age = Date.now() - (parseDbDate(job.createdAt)?.getTime() ?? Date.now());
      if (technicalAttempts >= 3 || (!contextReview && error.recovery === "retryable" && error.reason !== "daily_tokens" && age >= settings.retryWindowMs)) {
        await concludeIfOpen(job, `Разбор не завершён: ${error.reason}. Подробности сохранены руководителю.`, deps);
        finishFailed(error.reason);
        if (!request?.requestKind) await deps.reportFailure(job).catch(e => console.error("[queue] failed to report pipeline failure", e));
      } else {
        await concludeIfOpen(job, error.recovery === "blocked" ? `Разбор ожидает настройки сервиса: ${error.reason}. Сотруднику не нужно создавать новый PR.` : `Сервис временно недоступен (${error.reason}). Повторим автоматически.`, deps);
        const waitMinutes = error.reason === "daily_tokens" ? 60 : contextReview ? 2 ** Math.max(0, technicalAttempts - 1) : Math.min(2 ** Math.min(job.attempts, 5), 30);
        waitPipelineJob(job.id, error, waitMinutes * 60000);
        if (error.recovery === "blocked") progress("blocked");
      }
      return;
    }
    if (error instanceof CheckUpdateError) {
      console.error(`[queue] check update of job ${job.id} failed, retrying:`, error);
      rescheduleJob(job.id, { delayMs: 60_000 }, "check update failed");
      return;
    }
    if (error instanceof StaleReviewError) {
      if (request?.requestKind) {
        saveReviewResult(() => {
          finishJob(job.id, "superseded");
          progress("superseded");
        });
        return;
      }
      try {
        await startCommitReview(job.payload as ReviewParams, "restart");
      } catch {
        rescheduleJob(job.id, { delayMs: 60_000 }, "failed to refresh changed PR");
        return;
      }
      saveReviewResult(() => {
        const checkRunId = getJobCheckRun(job.id);
        const { owner, repo, installationId, prNumber } = job.payload as ReviewParams;
        if (checkRunId !== null && !job.checkConcluded) enqueueReviewNotification(job.prId, {
          owner, repo, installationId, prNumber, kind: "check", checkRunId,
          conclusion: "neutral", summary: automaticPrReview() ? "Заменён новым коммитом — разбирается последний."
            : "Пришёл новый коммит. Чтобы проверить текущую версию, напишите `/review` в PR.",
        });
        finishJob(job.id, "superseded");
      });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (job.kind === "overview") recordJobEvent(job.id, { type: "job_attempt_failed", attempt: job.attempts,
      reason: error !== null && typeof error === "object" && "reason" in error ? error.reason : "process_failure", error: message });
    if (job.kind === "overview" && stagedJobPublication(job.id)) {
      rescheduleJob(job.id, { delayMs: 60_000 }, "publication pending");
      return;
    }
    const age = Date.now() - (parseDbDate(job.createdAt)?.getTime() ?? Date.now());
    if (age >= settings.retryWindowMs || (job.kind === "overview" && job.attempts >= OVERVIEW_ATTEMPTS)) {
      console.error(`[queue] job ${job.id} failed for good:`, error);
      const checkUpdated = await concludeIfOpen(job, NOT_REVIEWED_FAILED, deps);
      if (checkUpdated) markCheckConcluded(job.id, "deadline");
      if (job.kind === "commit" && job.checkRunId !== null && !job.checkConcluded && !checkUpdated) {
        queueFailedCheckConclusion(job.id);
      } else {
        finishFailed(message);
      }
      if (!request?.requestKind) await deps.reportFailure(job).catch((reportError) => {
        console.error(`[queue] failed to report failure of job ${job.id}:`, reportError);
      });
      return;
    }
    // Backoff: 1, 2, 4 … minutes, at most 30.
    const attempts = job.kind === "overview" ? job.attempts : job.attempts + 1;
    const delayMs = Math.min(2 ** (attempts - 1), 30) * 60_000;
    console.warn(
      `[queue] job ${job.id} attempt ${attempts} failed, retry in ${delayMs / 60_000} min:`,
      message,
    );
    rescheduleJob(job.id, { delayMs }, message);
  }
}

/** Main-branch heads seen with a memory gap on the previous sync, by project. */
const gapSeen = new Map<number, string>();

/**
 * A project without an overview gets one at once. Other gaps must be seen on two syncs in a
 * row at the same head, so a merge whose close event is still being handled is not taken
 * for one.
 */
async function checkMemoryGap(project: { id: number; owner: string; repo: string }, installationId: number): Promise<void> {
  const { gap, head, initial } = await memoryGap(project, installationId);
  if (!gap || snapshotBlockedAt(project.id, head)) {
    gapSeen.delete(project.id);
    return;
  }
  if (!initial && gapSeen.get(project.id) !== head) {
    gapSeen.set(project.id, head);
    return;
  }
  gapSeen.delete(project.id);
  if (startOverview(project.id, initial ? "initial" : "gap") === "queued") {
    console.log(`[queue] overview of ${project.owner}/${project.repo} queued (${initial ? "no overview yet" : "memory gap"})`);
  }
}

/** Advance the durable checkpoint only after every page has been processed. */
export async function recoverMergedPullRequests(project: { id: number; owner: string; repo: string }, installationId: number, token: string): Promise<void> {
  const base = `/repos/${project.owner}/${project.repo}`;
  const since = Date.parse(mergedSyncSince(project.id));
  // GitHub timestamps have one-second precision. Replay the boundary second.
  const startedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
  // Updated order lets us stop at the checkpoint, even if older PRs receive new comments.
  for (let page = 1; ; page++) {
    const pulls = await githubRequest<Array<{ number: number; updated_at: string; merged_at: string | null }>>(
      `${base}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`, { token });
    for (const pr of pulls) {
      if (pr.merged_at && Date.parse(pr.merged_at) >= since) {
        await handlePullRequestClosed(project, pr.number, installationId);
      }
    }
    if (pulls.length < 100 || Date.parse(pulls[pulls.length - 1].updated_at) < since) break;
  }
  completeMergedSync(project.id, startedAt);
}

async function syncOpenPullRequests(): Promise<void> {
  for (const project of listAllProjects()) {
    markProgress();
    try {
      const installationId = await getRepoInstallationId(project.owner, project.repo);
      const token = await getInstallationToken(installationId);
      const pulls: Array<{ number: number; draft: boolean; author_association: string; title: string; user: {login: string} | null; head: {sha: string; ref: string}; base: {ref: string} }> = [];
      for (let page = 1; ; page++) {
        const batch = await githubRequest<typeof pulls>(
          `/repos/${project.owner}/${project.repo}/pulls?state=open&per_page=100&page=${page}`, { token });
        pulls.push(...batch);
        markProgress();
        if (batch.length < 100) break;
      }
      const currentStatus = getProject(project.id)?.status;
      if (currentStatus !== "active") {
        if (currentStatus === "paused")
          for (const pr of pulls) await notifyPausedPullRequest({projectId: project.id, number: pr.number, installationId});
        continue;
      }
      // All pages were received: absent PRs can safely be reconciled as closed.
      {
        const open = new Set(pulls.map((pr) => pr.number));
        for (const number of listOpenPullRequestNumbers(project.id)) {
          if (!open.has(number)) await handlePullRequestClosed(project, number, installationId);
        }
      }
      for (const pr of pulls) {
        if (pr.draft) continue;
        const member = await isProjectMember({
          owner: project.owner,
          repo: project.repo,
          login: pr.user?.login,
          association: pr.author_association,
          installationId,
        });
        if (!member) continue;
        await startCommitReview(
          {
            owner: project.owner,
            repo: project.repo,
            prNumber: pr.number,
            headSha: pr.head.sha,
            installationId,
            author: pr.user?.login ?? null,
            title: pr.title,
            baseRef: pr.base.ref,
            headRef: pr.head.ref,
          },
          "sync",
        );
        await acknowledgePullRequest({
          owner: project.owner, repo: project.repo,
          prNumber: pr.number, installationId,
        });
      }
      await recoverMergedPullRequests(project, installationId, token);
      await checkMemoryGap(project, installationId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[queue] sync of ${project.owner}/${project.repo} failed: ${message}`);
    }
  }
}

/**
 * Heartbeat to an external monitor: a GET of the URL while the queue is healthy, nothing
 * otherwise. A dead, stuck or failing worker goes silent, and the monitor alerts on that.
 */
async function sendHeartbeat(url: string): Promise<void> {
  let problems: string[];
  try {
    problems = queueProblems();
  } catch (error) {
    problems = [`queue state unreadable: ${error instanceof Error ? error.message : error}`];
  }
  if (problems.length) {
    console.warn(`[queue] heartbeat withheld: ${problems.join("; ")}`);
    return;
  }
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) console.warn(`[queue] heartbeat rejected: HTTP ${res.status}`);
  } catch (error) {
    console.warn(`[queue] heartbeat failed: ${error instanceof Error ? error.message : error}`);
  }
}

const inFlight = new Set<number>();
let lastBudgetRecheck = 0;

/** Dispatch calls these without waiting; each maintenance job has its own single-flight guard. */
export function backgroundReviewTask(label: string, interval: number, run: () => Promise<void>): () => void {
  let busy = false, next = 0;
  return () => {
    if (busy || Date.now() < next) return;
    busy = true;
    next = Date.now() + interval;
    void Promise.resolve().then(run)
      .catch(() => console.warn(`[queue] ${label} failed; it will be retried`))
      .finally(() => { busy = false; });
  };
}

export async function deliverReviewNotification(effect: ReviewNotification, prId: number): Promise<void> {
  if (effect.kind !== "check") return deliverAcknowledgement(effect, prId);
  if (effect.conclusion === "success") await concludeCheck(effect, effect.checkRunId, effect.summary);
  else await concludeUnreviewedCheck(effect, effect.checkRunId, effect.summary);
}

const scheduleCommands = backgroundReviewTask("review commands", TICK_MS, drainReviewCommands);
const scheduleDeadlines = backgroundReviewTask("overdue checks", TICK_MS, concludeOverdue);
const schedulePauses = backgroundReviewTask("pause notifications", TICK_MS, retryPauseNotifications);
const scheduleNotifications = backgroundReviewTask("review notifications", TICK_MS, () => drainReviewNotifications(deliverReviewNotification));
const scheduleInactivity = backgroundReviewTask("inactivity sweep", 86_400_000, async () => { await checkInactiveProjects(new Date()); });
const scheduleRepositories = backgroundReviewTask("repository sync", SWEEP_MS, syncOpenPullRequests);
const scheduleFindings = backgroundReviewTask("findings issue sync", FINDINGS_ISSUE_SYNC_MS, syncProjectFindingsIssues);
const scheduleBackup = backgroundReviewTask("database backup", SWEEP_MS, async () => { backupDatabase(); });
const scheduleHeartbeat = backgroundReviewTask("heartbeat", HEARTBEAT_MS, async () => {
  if (process.env.HEARTBEAT_URL) await sendHeartbeat(process.env.HEARTBEAT_URL);
});

async function tick(): Promise<void> {
  // A job left "running" by a crashed run would block its project until a restart.
  const stray = requeueStrayRunningJobs(inFlight);
  if (stray > 0) console.warn(`[queue] ${stray} stray running job(s) back in the queue`);

  const settings = queueSettings();
  const free = settings.concurrency - inFlight.size;
  if (free > 0) {
    wakeChangedPipelineJobs();
    if (Date.now() - lastBudgetRecheck >= 60_000) {
      lastBudgetRecheck = Date.now();
      wakeAffordablePipelineBudgetJobs();
    }
    for (const job of listDueJobs(settings.concurrency)) {
      if (inFlight.size >= settings.concurrency) break;
      if (inFlight.has(job.id)) continue;
      inFlight.add(job.id);
      void runJob(job)
        .catch((error) => console.error(`[queue] job ${job.id} crashed:`, error))
        .finally(() => inFlight.delete(job.id));
    }
  }

  scheduleCommands();
  scheduleDeadlines();
  schedulePauses();
  scheduleNotifications();
  scheduleInactivity();
  scheduleRepositories();
  scheduleFindings();
  scheduleBackup();
  scheduleHeartbeat();
}

type WorkerState = { started: boolean; busy: boolean; progressAt: number };
const state: WorkerState = ((globalThis as { __curatorWorker?: WorkerState }).__curatorWorker ??= {
  started: false,
  busy: false,
  progressAt: 0,
});

const STALL_MS = 15 * 60_000;

/** Record that the current tick is moving on; a long sweep over many projects is not a stall. */
function markProgress(): void {
  state.progressAt = performance.now();
}

/** Whether the worker is down or its current tick has made no progress for STALL_MS. */
export function workerStalled(now = performance.now()): boolean {
  return !state.started || (state.busy && now - state.progressAt > STALL_MS);
}

/** Start the worker once per process; only the language-model reviewer uses the queue. */
export function startWorker(): void {
  if (state.started) return;
  let reviewer: string;
  try {
    reviewer = getConfig().reviewer;
  } catch (error) {
    console.error("[queue] not started, service not configured:", error);
    return;
  }
  if (reviewer !== "llm") return;
  retirePendingCommentJobs();
  const requeued = requeueRunningJobs();
  if (requeued > 0) console.log(`[queue] ${requeued} interrupted job(s) back in the queue`);
  void removeStaleAgentDirs();
  setInterval(() => {
    if (state.busy) return;
    state.busy = true;
    markProgress();
    tick()
      .catch((error) => console.error("[queue] tick failed:", error))
      .finally(() => {
        state.busy = false;
      });
  }, TICK_MS);
  state.started = true;
}
