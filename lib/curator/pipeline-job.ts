import { getDb } from "@/lib/db";
import { ExecutionBudget, ExecutionBudgetError, type ExecutionBudgetSnapshot } from "@/lib/llm/execution";
import { hashText } from "./context-parts";
import { recordJobEvent } from "./diagnostics";
import { initialMapPrompt, prContextPrompt, prContextVerifyPrompt, projectAuditPrompt, projectAuditVerifyPrompt } from "./prompts";
import { recentTokens, saveReviewResult } from "./store";
import { SNAPSHOT_POLICY_VERSION } from "./snapshot-policy";
import { dailyTokenLimits } from "./token-limits";
import { startRequestedModel } from "./requested-review";
import { enqueueRequestedReviewStatus } from "./requested-review-status";
import type { ReviewParams } from "./review";

export const CONTEXT_PIPELINE_VERSION = "context-v3.10";
// Earlier PR checkpoints can contain discussion text in the input or derived results.
export const PR_CONTEXT_INPUT_VERSION = 2;
export function pipelineConfigurationFingerprint(): string {
  const settings = ["LLM_PROVIDER", "LLM_MODEL", "AGENT_MODEL", "LLM_FALLBACK_PROVIDER", "LLM_FALLBACK_MODEL",
    "PR_CONTEXT_TOKENS", "PR_MODEL_MAX_OUTPUT_TOKENS", "INITIAL_MAP_CONTEXT_TOKENS", "LLM_FALLBACK_CONTEXT_TOKENS", "PR_TOKENS_PER_RUN", "OVERVIEW_TOKENS_PER_RUN", "PR_TIMEOUT_MS", "INITIAL_OVERVIEW_MODE", "TOKENS_PER_DAY", "TOKENS_PER_PROJECT_DAY",
    "PROJECT_AUDIT_ENABLED", "PROJECT_AUDIT_TOKENS_PER_RUN", "PROJECT_AUDIT_CONTEXT_TOKENS", "PROJECT_AUDIT_TIMEOUT_MS"];
  return hashText(JSON.stringify([CONTEXT_PIPELINE_VERSION, SNAPSHOT_POLICY_VERSION, settings.map(k => [k, process.env[k]]),
    ["SELECTEL_API_KEY", "PROVOD_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"].map(k => hashText(process.env[k] ?? "")),
    initialMapPrompt(), prContextPrompt(false), prContextPrompt(true), prContextVerifyPrompt(), projectAuditPrompt(), projectAuditVerifyPrompt()]));
}
export interface PipelineJobState {
  version: string;
  budget?: ExecutionBudgetSnapshot;
  revisions?: { base: string; mergeBase: string; head: string };
  input?: unknown;
  prInputVersion?: number;
  quality?: "complete" | "limited" | "not_reviewed";
  recovery?: "retryable" | "blocked" | "terminal";
  delivery?: "pending" | "delivered" | "not_applicable";
  reason?: string;
  reconciled?: boolean;
  configuration?: string;
  budgetRequest?: { tokens: number; ignoreProject: boolean };
  technicalAttempts?: number;
}
export function loadPipelineJob(jobId: number): PipelineJobState {
  const row = getDb().prepare("SELECT json_extract(payload,'$.contextPipeline') AS state FROM review_jobs WHERE id=?").get(jobId);
  if (!row) throw new Error("Pipeline job no longer exists");
  return typeof row.state === "string" ? JSON.parse(row.state) as PipelineJobState : { version: CONTEXT_PIPELINE_VERSION };
}
export function patchPipelineJob(jobId: number, patch: Partial<PipelineJobState>): PipelineJobState {
  const value = { ...loadPipelineJob(jobId), ...patch, version: CONTEXT_PIPELINE_VERSION };
  getDb().prepare("UPDATE review_jobs SET payload=json_set(payload,'$.contextPipeline',json(?)) WHERE id=?")
    .run(JSON.stringify(value), jobId);
  return value;
}
/** Every attempt has a fresh active deadline, but all attempts share one token allowance. */
export function durablePipelineBudget(jobId: number, maxTokens: number, timeoutMs: number) {
  const previous = loadPipelineJob(jobId).budget;
  const interrupted = previous?.calls.filter(c => c.status === "started") ?? [];
  const persist = () => patchPipelineJob(jobId, { budget: budget.snapshot() });
  const budget = new ExecutionBudget({ maxTokens, deadlineAt: Date.now() + timeoutMs,
    spent: previous?.spent, toolCalls: previous?.toolCalls, outputChars: previous?.outputChars,
    unknownTokens: (previous?.unknownTokens ?? 0) + interrupted.reduce((sum, call) => sum + (call.reservedTokens ?? 0), 0),
    calls: previous?.calls.map(c => c.status === "started" ? { ...c, status: "unknown", completionReason: "interrupted", usageSource: "unknown" } : c),
    beforeCall(call) {
      startRequestedModel(jobId, () => admitPipelineDailyCall(jobId, call.reservedTokens ?? 0));
    },
    onCall(call) { persist(); recordJobEvent(jobId, { type: "llm_call_accounting", ...call }); },
  });
  persist();
  return { budget, persist };
}
export class PipelineWaitError extends Error {
  constructor(readonly reason: string, readonly recovery: "blocked" | "retryable") {
    super(`Разбор ожидает ${recovery === "blocked" ? "изменения настроек" : "повтора сервиса"}: ${reason}`);
  }
}
export function blockedPipelineConfiguration(jobId: number): PipelineWaitError {
  patchPipelineJob(jobId, { quality: "not_reviewed", recovery: "blocked", reason: "configuration_error", configuration: pipelineConfigurationFingerprint(), delivery: "not_applicable" });
  recordJobEvent(jobId, { type: "pipeline_wait", reason: "configuration_error", recovery: "blocked" });
  return new PipelineWaitError("configuration_error", "blocked");
}
export function pipelineFailure(error: unknown): PipelineWaitError {
  if (error instanceof PipelineWaitError) return error;
  const reason = error instanceof ExecutionBudgetError ? error.reason :
    error && typeof error === "object" && "reason" in error ? String(error.reason) :
      error instanceof Error && /invalid_format|context_limit|incomplete_snapshot|configuration_error/.test(error.message) ? error.message.split(":")[0] : "process_failure";
  const blocked = ["token_limit", "context_limit", "invalid_format", "output_limit", "incomplete_snapshot", "no_progress", "stall", "configuration_error", "model_configuration", "daily_capacity"].includes(reason) ||
    !!error && typeof error === "object" && "retryable" in error && error.retryable === false;
  return new PipelineWaitError(reason, blocked ? "blocked" : "retryable");
}
/** No clock-based paid retries for a persistent blocker; wake only after configuration changes. */
export function wakeChangedPipelineJobs(): number {
  const configuration = pipelineConfigurationFingerprint();
  const rows = getDb().prepare("SELECT id, json_extract(payload,'$.contextPipeline.configuration') AS configuration FROM review_jobs WHERE status='queued' AND note IN ('pipeline-blocked', 'budget-wait')").all();
  let woke = 0;
  for (const row of rows) if (row.configuration !== configuration) {
    getDb().prepare("UPDATE review_jobs SET note=NULL, run_after=datetime('now'), updated_at=datetime('now') WHERE id=? AND status='queued'").run(row.id);
    recordJobEvent(Number(row.id), { type: "pipeline_configuration_changed", configuration }); woke++;
  }
  return woke;
}
export function parkPipelineBudget(jobId: number, projectId: number, requirement?: { tokens: number; ignoreProject: boolean }): boolean {
  const prior = loadPipelineJob(jobId);
  const configuration = pipelineConfigurationFingerprint();
  // A coarse preflight must not replace the exact price of the previously refused call.
  const stored = prior.configuration === configuration ? prior.budgetRequest : undefined;
  const request = stored && (!requirement || (stored.ignoreProject === requirement.ignoreProject && stored.tokens >= requirement.tokens))
    ? stored : requirement;
  if (prior.reason !== "daily_tokens" || prior.configuration !== configuration || requirement)
    patchPipelineJob(jobId, { reason: "daily_tokens", recovery: "retryable", configuration, budgetRequest: request });
  const now = Math.floor(Date.now() / 1000);
  // An admission can also be denied by an in-flight reservation that settles early.
  // Never poll the review executor itself just to check that reservation.
  const db = getDb();
  const row = db.prepare("SELECT pull_request_id AS prId,payload FROM review_jobs WHERE id=?").get(jobId);
  const params = JSON.parse(String(row?.payload ?? "{}")) as ReviewParams;
  const wake = request ? pipelineBudgetWake(projectId, request.tokens, request.ignoreProject, now, params.requestKind === "manual" && !params.coveredMergeSha) : now + 3600;
  return saveReviewResult(() => {
    const updated = db.prepare(`UPDATE review_jobs SET status='queued', note='budget-wait', last_error=NULL,
      run_after=datetime(?, 'unixepoch'), updated_at=datetime('now') WHERE id=? AND status IN ('queued', 'running')`).run(wake, jobId);
    if (updated.changes && params.requestKind) enqueueRequestedReviewStatus(Number(row?.prId), params,
      { phase: "budget", jobId, headSha: params.headSha, retryAt: new Date(wake * 1000).toISOString() });
    return !!updated.changes;
  });
}

export function countTechnicalPipelineFailure(jobId: number, reason: string): number {
  const count = (loadPipelineJob(jobId).technicalAttempts ?? 0) + 1;
  patchPipelineJob(jobId, { technicalAttempts: count, reason });
  return count;
}

export function waitPipelineJob(jobId: number, wait: PipelineWaitError, delayMs: number): void {
  getDb().prepare("UPDATE review_jobs SET status='queued', note=?, last_error=?, run_after=datetime('now',?), updated_at=datetime('now') WHERE id=? AND status='running'")
    .run(wait.recovery === "blocked" ? "pipeline-blocked" : null, wait.message, `+${Math.max(1, Math.ceil(delayMs / 1000))} seconds`, jobId);
}
export function prCheckpointScope(jobId: number, revisions: NonNullable<PipelineJobState["revisions"]>): string {
  return `pr:${jobId}:input-v${PR_CONTEXT_INPUT_VERSION}:${hashText(JSON.stringify(revisions))}`;
}

export function hasSavedPipelineFinal(jobId: number, prReview: boolean): boolean {
  if (prReview) {
    const state = loadPipelineJob(jobId);
    return state.prInputVersion === PR_CONTEXT_INPUT_VERSION && !!state.revisions &&
      !!getDb().prepare("SELECT 1 FROM context_pipeline_parts WHERE job_id=? AND scope=? AND part_id='pr-final'")
        .get(jobId, prCheckpointScope(jobId, state.revisions));
  }
  return !!getDb().prepare("SELECT 1 FROM context_pipeline_parts WHERE job_id=? AND part_id IN ('pr-final','final','audit-final') LIMIT 1").get(jobId);
}

/** Admission liability, separate from billed UI usage: in-flight/unknown and unrecorded usage. */
const DAY_SECONDS = 86400;
export function pipelineDailyLiability(projectId: number | null, now = Math.floor(Date.now() / 1000)): number {
  const rows = getDb().prepare(`SELECT j.id, j.status, j.kind, j.payload,
    COALESCE((SELECT SUM(COALESCE(a.tokens_in,0)+COALESCE(a.tokens_out,0)) FROM analyses a
      WHERE json_extract(a.diagnostics_json,'$.jobId')=j.id AND a.created_at>datetime(@since,'unixepoch')),0) AS billed
    FROM review_jobs j JOIN pull_requests pr ON pr.id=j.pull_request_id
    WHERE (@projectId IS NULL OR pr.project_id=@projectId) AND j.updated_at>datetime(@since,'unixepoch')`).all({ projectId, since: now - DAY_SECONDS });
  const since = (now - DAY_SECONDS) * 1000;
  let liability = 0;
  for (const row of rows) {
    const payload = JSON.parse(String(row.payload)) as { reviewMode?: string; initialMapMode?: string; contextPipeline?: PipelineJobState; checkpoint?: { budget?: ExecutionBudgetSnapshot } };
    const snapshot = payload.contextPipeline?.budget ?? payload.checkpoint?.budget;
    const calls = snapshot?.calls.filter(c => c.startedAt > since) ?? [];
    const known = calls.reduce((sum, c) => sum + c.inputTokens + c.outputTokens, 0);
    const unknown = calls.filter(c => c.status === "started" || c.status === "unknown").reduce((sum, c) => sum + (c.reservedTokens ?? 0), 0);
    liability += Math.max(0, known - Number(row.billed)) + unknown;
  }
  return liability;
}
/** Synchronous before-start admission: reserve this request, not an entire 950k cap for a tiny PR. */
export function admitPipelineDailyCall(jobId: number, requestTokens: number, ignoreProject = false): void {
  const row = getDb().prepare(`SELECT pr.project_id AS project,json_extract(j.payload,'$.requestKind')='manual'
    AND json_extract(j.payload,'$.coveredMergeSha') IS NULL AS manual
    FROM review_jobs j JOIN pull_requests pr ON pr.id=j.pull_request_id WHERE j.id=?`).get(jobId);
  if (!row) throw new Error("Pipeline job no longer exists");
  const { dailyTokens: total, projectDailyTokens: project } = dailyTokenLimits();
  const manual = !!row.manual;
  if (total > 0 && requestTokens > total || !ignoreProject && project > 0 && requestTokens > projectBudget(project, manual)) throw new ExecutionBudgetError("daily_capacity");
  if (!pipelineBudgetFits(Number(row.project), requestTokens, ignoreProject, Math.floor(Date.now() / 1000), manual)) {
    patchPipelineJob(jobId, { budgetRequest: { tokens: requestTokens, ignoreProject } });
    throw new ExecutionBudgetError("daily_tokens");
  }
}

/** A running reservation can settle cheaply before its projected 24-hour expiry. */
export function wakeAffordablePipelineBudgetJobs(): number {
  const db = getDb();
  const waiting = db.prepare(`SELECT j.id, pr.project_id AS project
    FROM review_jobs j JOIN pull_requests pr ON pr.id=j.pull_request_id
    WHERE j.status='queued' AND j.note='budget-wait' AND j.run_after>datetime('now')
      AND json_extract(j.payload,'$.contextPipeline.budgetRequest.tokens') IS NOT NULL`).all();
  const wake = db.prepare("UPDATE review_jobs SET run_after=datetime('now') WHERE id=? AND status='queued' AND note='budget-wait'");
  let count = 0;
  for (const row of waiting)
    if (resumeBudgetWait(Number(row.id), Number(row.project))) count += Number(wake.run(row.id).changes);
  return count;
}

export function resumeBudgetWait(jobId: number, projectId: number): boolean {
  const request = loadPipelineJob(jobId).budgetRequest;
  const row = getDb().prepare(`SELECT json_extract(payload,'$.requestKind')='manual'
    AND json_extract(payload,'$.coveredMergeSha') IS NULL AS manual FROM review_jobs WHERE id=?`).get(jobId);
  return !request || pipelineBudgetFits(projectId, request.tokens, request.ignoreProject, Math.floor(Date.now() / 1000), !!row?.manual);
}

function projectBudget(limit: number, manual: boolean): number {
  return manual ? limit - Math.floor(limit / 4) : limit;
}

function pipelineBudgetFits(projectId: number, tokens: number, ignoreProject: boolean, at: number, manual: boolean): boolean {
  const { dailyTokens: total, projectDailyTokens: project } = dailyTokenLimits();
  return !(total > 0 && recentTokens(null, at) + pipelineDailyLiability(null, at) + tokens > total ||
    !ignoreProject && project > 0 && recentTokens(projectId, at) + pipelineDailyLiability(projectId, at) + tokens > projectBudget(project, manual));
}

/** First second when the known rolling charges and reservations no longer block a call. */
export function pipelineBudgetWake(projectId: number, tokens: number, ignoreProject: boolean, now: number, manual = false): number {
  let lo = now + 1, hi = now + DAY_SECONDS + 1;
  // The projection has no new charges. On each later admission the actual budget is checked again.
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (pipelineBudgetFits(projectId, tokens, ignoreProject, mid, manual)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}
