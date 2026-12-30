import { getDb } from "@/lib/db";
import { collectFullReviewContext } from "./context";
import { recordJobEvent, saveAnalysisDiagnostics } from "./diagnostics";
import { runPrPipeline, type PrPipelineResult } from "./pr-pipeline";
import { sqlitePipelineStore } from "./pipeline-store";
import { captureReviewSnapshot, withReviewRepository } from "./pr-full-diff";
import { durablePipelineBudget, loadPipelineJob, patchPipelineJob, pipelineConfigurationFingerprint, pipelineFailure, PipelineWaitError, PR_CONTEXT_INPUT_VERSION, prCheckpointScope } from "./pipeline-job";
import { confirmMergedFixes, renderComment, afterReviewReconciliation, StaleReviewError, type ReviewOutcome, type ReviewParams, type ReviewRunContext } from "./review";
import { applyReconciliation, getPullRequest, loadOpenFindings, recordAnalysis, saveReviewResult } from "./store";
import type { PrPipelineOptions } from "./pr-pipeline";
import { automaticallyRetryExecution } from "@/lib/llm/execution";
import { getInstallationToken } from "@/lib/github/auth";
import { githubRequest } from "@/lib/github/api";
import { withPrLock } from "./pr-lock";
import type { ClosedPullRequest } from "./review";

export interface ContextReviewDependencies {
  targets: Awaited<ReturnType<typeof import("@/lib/agent/pr-targets.mts")["configuredPrTargets"]>>;
  withRepository: typeof withReviewRepository;
  ask?: PrPipelineOptions["ask"];
}

export async function runContextReview(params: ReviewParams, prId: number, jobId: number, context: ReviewRunContext, dependencies?: ContextReviewDependencies): Promise<ReviewOutcome> {
  let targets: ContextReviewDependencies["targets"];
  try { targets = dependencies?.targets ?? (await import("@/lib/agent/pr-targets.mts")).configuredPrTargets(); }
  catch {
    patchPipelineJob(jobId, { quality: "not_reviewed", recovery: "blocked", reason: "model_configuration", configuration: pipelineConfigurationFingerprint() });
    throw new PipelineWaitError("model_configuration", "blocked");
  }
  const previousBudget = loadPipelineJob(jobId).budget;
  const cacheMaximum = Math.max(1, (previousBudget?.spent.input ?? 0) + (previousBudget?.spent.output ?? 0) + (previousBudget?.unknownTokens ?? 0));
  const execution = durablePipelineBudget(jobId, context.cacheOnly ? cacheMaximum : targets.maxTokens, targets.timeoutMs), { budget } = execution;
  const configuration = pipelineConfigurationFingerprint();
  let input: Awaited<ReturnType<typeof collectFullReviewContext>> | undefined;
  let result: PrPipelineResult | undefined;
  let snapshotFailure: { stage: string; detail: string } | undefined;
  const record = (outcome: "ok" | "partial" | "error" | "stale" | "budget_wait", reason?: string) => saveReviewResult(() => {
    execution.persist();
    const charged = getDb().prepare(`SELECT COALESCE(SUM(tokens_in),0) AS input, COALESCE(SUM(tokens_out),0) AS output
      FROM analyses WHERE json_extract(diagnostics_json,'$.jobId')=?`).get(jobId) as { input: number; output: number };
    const tokensIn = Math.max(0, budget.spent.input - charged.input);
    const tokensOut = Math.max(0, budget.spent.output - charged.output);
    if (outcome === "budget_wait" && tokensIn + tokensOut === 0) return null;
    const id = recordAnalysis({ prId, headSha: params.headSha, trigger: "commit", outcome, mode: "context",
      provider: [...new Set(budget.calls.map(c => c.provider))].join("+") || targets.primary.provider,
      model: targets.primary.model.id, materials: outcome === "budget_wait" ? undefined : input?.materials, summary: reason ?? result?.result.summary,
      rawResponse: result && outcome !== "budget_wait" ? JSON.stringify(result.result) : reason, tokensIn, tokensOut,
      overviewReason: outcome === "ok" || outcome === "partial" ? result?.result.refreshOverview : null });
    if (outcome === "budget_wait") saveAnalysisDiagnostics(id, { version: 1, jobId, reason });
    else saveAnalysisDiagnostics(id, { ...result?.diagnostics, snapshotFailure, version: 1, jobId, reason: reason ?? (result?.quality === "complete" ? "completed" : "limited"), budget: budget.snapshot(), calls: budget.calls,
      quality: result?.quality ?? "not_reviewed", recovery: outcome === "ok" || outcome === "partial" ? "terminal" : loadPipelineJob(jobId).recovery,
      delivery: outcome === "ok" || outcome === "partial" ? "pending" : "not_applicable", configuration });
    return id;
  });
  try {
    await (dependencies?.withRepository ?? withReviewRepository)(params, async repository => {
      const pinned = loadPipelineJob(jobId);
      if (pinned.revisions && pinned.revisions.head !== repository.head) throw new StaleReviewError();
      const revisions = { base: repository.base, mergeBase: repository.mergeBase, head: repository.head };
      const sameRevision = !pinned.revisions || pinned.revisions.base === repository.base && pinned.revisions.mergeBase === repository.mergeBase;
      if (!sameRevision) recordJobEvent(jobId, { type: "pr_base_replanned", previous: pinned.revisions, revisions });
      input = (sameRevision && pinned.prInputVersion === PR_CONTEXT_INPUT_VERSION ? pinned.input as typeof input : undefined)
        ?? await collectFullReviewContext(params, prId, repository);
      patchPipelineJob(jobId, { revisions, input, prInputVersion: PR_CONTEXT_INPUT_VERSION, configuration, delivery: "not_applicable" });
      result = await runPrPipeline({ repository, context: input.prompt, ...targets, budget,
        prior: input.prior, dismissed: input.dismissed, ask: dependencies?.ask,
        store: sqlitePipelineStore(prCheckpointScope(jobId, revisions), jobId),
        capabilityKey: configuration, onEvent: event => { recordJobEvent(jobId, event); execution.persist(); } });
      const issues = result.diagnostics.issues as Array<{ reason: string; retryable: boolean }>;
      if (params.requestKind && issues.some(i => i.reason === "superseded")) throw new StaleReviewError();
      if (issues.some(i => i.retryable || automaticallyRetryExecution(i.reason))) throw new PipelineWaitError(issues.find(i => i.retryable || automaticallyRetryExecution(i.reason))!.reason, "retryable");
      const blocked = issues.find(i => ["token_limit", "invalid_format", "output_limit", "daily_capacity", "model_configuration", "configuration_error", "provider_http"].includes(i.reason));
      if (blocked) throw new PipelineWaitError(blocked.reason, "blocked");
      if (context.isCurrent && !context.isCurrent() || context.validateCurrent && !await context.validateCurrent()) throw new StaleReviewError();
    }, budget);
    if (!result || !input) throw new Error("Missing PR pipeline result");
    const completed = result, captured = input;
    const proposedFixes = () => loadOpenFindings(prId).flatMap(f => {
      const decision = completed.result.findings.find(c => c.priorId === f.id && c.status === "closed");
      return decision ? [{ ...f, pathChanges: decision.pathChanges }] : [];
    });
    if (params.requestKind) return await withPrLock(params, async () => {
      const live = await githubRequest<ClosedPullRequest>(`/repos/${params.owner}/${params.repo}/pulls/${params.prNumber}`, {
        token: await getInstallationToken(params.installationId),
      });
      const row = getDb().prepare("SELECT json_extract(payload,'$.coveredMergeSha') AS sha FROM review_jobs WHERE id=?").get(jobId);
      const landing = params.mergedCommitSha ?? row?.sha;
      const fixesFinal = typeof landing === "string" && live.merged && live.merge_commit_sha === landing && live.base.ref === live.base.repo.default_branch;
      const newerCommit = live.head.sha !== params.headSha;
      const pinned = loadPipelineJob(jobId).revisions;
      const stillOpen = live.state === "open" && !newerCommit && (live.base.sha === pinned?.base ||
        (await captureReviewSnapshot(params, live)).mergeBase === pinned?.mergeBase);
      const fixes = fixesFinal ? await confirmMergedFixes(params, proposedFixes(), params.headSha, live) : undefined;
      return saveReviewResult(() => {
        const outcome = completed.quality === "complete" ? "ok" : "partial";
        const analysisId = record(outcome)!;
        const { statusChanges, kept } = stillOpen || fixesFinal ? applyReconciliation(prId, analysisId, completed.result, {
          allowedPriorIds: new Set(captured.prior.map(f => f.id)), reopenableIds: new Set(captured.dismissed.map(f => f.id)),
          allowNew: true, changed: completed.changed, fixesFinal, finalFixIds: fixes,
          branch: params.headRef, branchFindingsOnly: !fixesFinal,
        }) : { statusChanges: [], kept: [] };
        if (fixesFinal) afterReviewReconciliation(params, prId, true, kept);
        const report: ReviewOutcome = { analysisId, outcome, summary: completed.result.summary, statusChanges, kept, newerCommit,
          comment: renderComment(completed.result, statusChanges, { kept }) };
        patchPipelineJob(jobId, { quality: completed.quality, recovery: "terminal", delivery: "pending", reconciled: stillOpen || fixesFinal,
          reason: outcome === "ok" ? "completed" : "limited" });
        context.stage?.(report);
        return report;
      });
    });
    const capturedPr = getPullRequest(prId);
    const fixesFinal = context.fixesFinal?.() ?? false;
    const finalFixIds = fixesFinal ? await confirmMergedFixes(params, proposedFixes(), params.headSha) : undefined;
    // The final network validation follows merge-fix lookups too; no await remains before apply.
    const current = await githubRequest<{ head: { sha: string }; base: { sha: string }; state?: string; merged?: boolean }>(
      `/repos/${params.owner}/${params.repo}/pulls/${params.prNumber}`, { token: await getInstallationToken(params.installationId) });
    if (current.head.sha !== params.headSha || current.state === "closed" && !current.merged) throw new StaleReviewError();
    if (current.base.sha !== loadPipelineJob(jobId).revisions?.base) {
      patchPipelineJob(jobId, { revisions: undefined, input: undefined });
      throw new PipelineWaitError("base_changed", "retryable");
    }
    if (current.merged && capturedPr?.state !== "merged" ||
      context.fixesFinal && context.fixesFinal() !== fixesFinal) throw new PipelineWaitError("pr_state_changed", "retryable");
    if (context.isCurrent && !context.isCurrent()) throw new StaleReviewError();
    return saveReviewResult(() => {
      const outcome = completed.quality === "complete" ? "ok" : "partial";
      const analysisId = record(outcome)!;
      const { statusChanges, kept } = applyReconciliation(prId, analysisId, completed.result, {
        allowedPriorIds: new Set(captured.prior.map(p => p.id)), reopenableIds: new Set(captured.dismissed.map(p => p.id)),
        allowNew: true, changed: completed.changed, fixesFinal, finalFixIds, branch: params.headRef ?? getPullRequest(prId)?.headRef ?? null,
      });
      afterReviewReconciliation(params, prId, fixesFinal, kept);
      const report: ReviewOutcome = { analysisId, comment: renderComment(completed.result, statusChanges, { kept }),
        outcome, summary: completed.result.summary, statusChanges, kept };
      patchPipelineJob(jobId, { quality: completed.quality, recovery: "terminal", delivery: "pending", reason: completed.quality === "complete" ? "completed" : "limited" });
      context.stage?.(report);
      return report;
    });
  } catch (error) {
    if (error instanceof StaleReviewError || error instanceof Error && error.message.startsWith("superseded:")) { record("stale", "superseded"); throw new StaleReviewError(); }
    const failure = pipelineFailure(error);
    const wait = context.cacheOnly && failure.reason === "token_limit" ? new PipelineWaitError("daily_tokens", "retryable") : failure;
    patchPipelineJob(jobId, { quality: result?.quality ?? "not_reviewed", recovery: wait.recovery, reason: wait.reason, configuration });
    if (error && typeof error === "object" && "snapshotStage" in error && "snapshotDetail" in error) {
      const safe = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9_-]{1,60}$/i.test(value);
      if (safe(error.snapshotStage) && safe(error.snapshotDetail)) {
        snapshotFailure = { stage: error.snapshotStage, detail: error.snapshotDetail };
        recordJobEvent(jobId, { type: "pr_snapshot_failed", reason: wait.reason, ...snapshotFailure });
      }
    }
    record(wait.reason === "daily_tokens" ? "budget_wait" : "error", wait.reason);
    throw wait;
  } finally { execution.persist(); }
}
