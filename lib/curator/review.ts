import { publicText } from "@/lib/github/public-text";
import { MISSING_FILES_REASON } from "./finding";
import { projectFindingsIssueNumber } from "@/lib/curator/project-findings-issue";
export { publicText } from "@/lib/github/public-text";
import { withPrLock } from "@/lib/curator/pr-lock";
import { enqueueReviewNotification } from "./notification-outbox";
import { dailyTokenLimits } from "./token-limits";
import { githubRequest } from "@/lib/github/api";
import { getInstallationToken } from "@/lib/github/auth";
import { concludeCheckRun, createCheckRun } from "@/lib/github/checks";
import { findIssueComment, postIssueCommentOnce } from "@/lib/github/comments";
import { chat, type ChatMessage, type ChatResult } from "@/lib/llm/chat";
import { addSpend, emptySpend, mergeSpend, type Spend } from "@/lib/llm/spend";
import { getDb } from "@/lib/db";
import { automaticPrReview, getConfig, reviewMode } from "@/lib/config";
import { captureMergedReviewSnapshot, captureReviewSnapshot, reviewSnapshotCovers, type ReviewSnapshot } from "./pr-full-diff";
import { enqueueSnapshotReview, requestedReviewLimit, snapshotCandidates, supersedeUnstartedRequests } from "./requested-review";
import { enqueueRequestedReviewStatus } from "./requested-review-status";
import { AgentProcessError, agentModel, withAgentRun } from "@/lib/agent/run";
import { collectReviewContext } from "@/lib/curator/context";
import { isProjectMember } from "@/lib/github/members";
import { advanceMemory } from "@/lib/curator/memory";
import { verifyFindings } from "@/lib/curator/verify";
import { bringsFirstWork, startOverview } from "@/lib/curator/overview";
import { agentRules, reviewPrompt } from "@/lib/curator/prompts";
import {
  FINDING_AREAS,
  LOCATION_KINDS,
  type FindingArea,
  type FindingLocation,
  type LocationKind,
  type Severity,
} from "@/lib/curator/finding";
import { areaLabel, locationText, plural, severityLabel, severityRank } from "@/lib/format";
import {
  adoptMergedBranchFindings,
  applyReconciliation,
  enqueueCommitJob,
  getJobCheckRun,
  getPullRequest,
  setJobCheckRun,
  takeOverviewRequest,
  hasJobForHead,
  getProjectByRepo,
  getProject,
  hasSuccessfulCommitAnalysis,
  loadOpenFindings,
  pendingPrFixes,
  latestCommitAnalysisOutcome,
  latestCommitAnalysis,
  recordAnalysis,
  recordEventOnce,
  recordPullRequestClosed,
  saveReviewResult,
  stageJobPublication,
  stagedJobPublication,
  setJobPublishedAnalysis,
  supersedeCommitJobs,
  upsertParticipant,
  upsertPullRequest,
  type AnalysisMode,
  type FindingStatus,
  type KeptFinding,
  type PriorFinding,
  type PullRequestState,
  type ReconcileResult,
  type ReconciledFinding,
  type StatusChange,
} from "@/lib/curator/store";

/** Общие координаты pull request, которые нужны на каждом шаге разбора. */
export interface ReviewParams {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  installationId: number;
  author?: string | null;
  title?: string | null;
  /** Real PR state; defaults to "open" (commit events only arrive for open PRs). */
  state?: PullRequestState;
  /** Branches of the PR: the one it merges into and its own. */
  baseRef?: string | null;
  headRef?: string | null;
  /** The PR is merged into the repository's default branch. */
  mergedIntoDefault?: boolean;
  requestKind?: "manual" | "merge";
  requestStartedAt?: number;
  snapshot?: ReviewSnapshot;
  mergedCommitSha?: string;
  coveredMergeSha?: string;
  coveredByJobId?: number;
  prBody?: string | null;
}

const COMMENT_MARKER = "🤖 **AI Curator**";

const VALID_STATUSES = new Set(["open", "closed", "dismissed", "reopened", "pending"]);

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

// Older answers used high/medium/low; they map onto the current three levels.
const SEVERITY_ALIASES: Record<string, Severity> = {
  critical: "critical",
  high: "critical",
  important: "important",
  medium: "important",
  info: "info",
  low: "info",
};

function parseSeverity(raw: string | null): Severity | null {
  return raw ? (SEVERITY_ALIASES[raw.toLowerCase()] ?? null) : null;
}

/** Locations from the answer; a legacy single file/lines pair becomes one file location. */
function parseLocations(f: Record<string, unknown>): FindingLocation[] {
  if (!Array.isArray(f.locations)) {
    const file = str(f.file);
    return file ? [{ kind: "file", target: file, detail: str(f.lines) }] : [];
  }
  const out: FindingLocation[] = [];
  for (const item of f.locations) {
    if (typeof item !== "object" || item === null) continue;
    const loc = item as Record<string, unknown>;
    const target = str(loc.target);
    if (!target) continue;
    const kind = str(loc.kind);
    const known = LOCATION_KINDS.includes(kind as LocationKind) ? (kind as LocationKind) : "other";
    // Models often write "строки 10-12"; keep bare line numbers so links get an anchor.
    const detail = str(loc.detail);
    out.push({
      kind: known,
      target,
      detail: known === "file" && detail ? detail.replace(/^(строки|строка|стр\.?|lines?)\s*/i, "") : detail,
    });
  }
  return out;
}

/** Достать JSON из ответа модели (в т.ч. из ```json-блока) и привести к ReconcileResult. */
export function parseModelJson(raw: string): ReconcileResult | null {
  let text = raw.trim();
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*)```/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  } else if (!text.startsWith("[")) {
    const first = text.indexOf("{");
    const last = text.lastIndexOf("}");
    if (first !== -1 && last !== -1 && last > first) {
      text = text.slice(first, last + 1);
    }
  }

  let data: unknown;
  try {
    const normalized = text.replace(/"(?:\\[\s\S]|[^"\\])*"/g, (field) =>
      field.replace(/[\u0000-\u001f]/g, (char) => JSON.stringify(char).slice(1, -1)));
    data = JSON.parse(normalized);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) {
    return null;
  }
  // Models sometimes answer with the findings array alone.
  const obj = (Array.isArray(data) ? { findings: data } : data) as Record<string, unknown>;
  if (!Array.isArray(obj.findings)) {
    return null;
  }

  const findings: ReconciledFinding[] = [];
  for (const item of obj.findings) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const f = item as Record<string, unknown>;
    const title = typeof f.title === "string" ? f.title.trim() : "";
    if (title === "") {
      continue;
    }
    const status =
      typeof f.status === "string" && VALID_STATUSES.has(f.status)
        ? (f.status as ReconciledFinding["status"])
        : "open";
    const priorId =
      typeof f.prior_id === "number" && Number.isInteger(f.prior_id) ? f.prior_id : null;
    const area = str(f.area);
    findings.push({
      priorId,
      status,
      area: FINDING_AREAS.includes(area as FindingArea) ? (area as FindingArea) : null,
      severity: parseSeverity(str(f.severity)),
      title,
      description: str(f.description),
      locations: parseLocations(f),
      verify: str(f.verify),
      evidence: str(f.evidence),
      impact: str(f.impact),
      recommendation: str(f.recommendation),
      reason: str(f.reason),
    });
  }

  const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
  return { summary, findings, notes: str(obj.notes), refreshOverview: str(obj.refresh_overview) };
}

/** A quoted fragment as a code block; the fence is longer than any backtick run inside. */
function codeBlock(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((s) => s.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text.trim()}\n${fence}`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function renderComment(
  result: ReconcileResult,
  changes: StatusChange[],
  extra: { kept?: KeptFinding[] } = {},
): string {
  const open = result.findings.filter(
    (f) => f.status === "open" || f.status === "reopened",
  );

  const parts: string[] = [COMMENT_MARKER, ""];
  if (result.skippedPriorIds?.length) {
    parts.push(`Из-за ошибки чтения файлов пропущены замечания № ${result.skippedPriorIds.join(", ")}. Их статус сохранён.`, "");
  }
  if (open.length === 0) {
    parts.push("Подтверждённых замечаний по этим изменениям нет.", "");
  } else {
    // Most serious first: the list on top and the sections below keep the same numbers.
    const sorted = [...open].sort((a, b) => severityRank(b.severity ?? null) - severityRank(a.severity ?? null));
    parts.push(`**Нашёл ${open.length} ${plural(open.length, "проблему", "проблемы", "проблем")}:**`);
    sorted.forEach((f, i) => parts.push(`${i + 1}. ${publicText(f.title)} — ${severityLabel(f.severity ?? null)}`));
    parts.push("");
    sorted.forEach((f, i) => {
      const badge = f.status === "reopened" ? " (открыта повторно)" : "";
      parts.push("---", `### ${i + 1}. ${publicText(f.title)}${badge}`);
      parts.push(`_${capitalize(severityLabel(f.severity ?? null))} · ${areaLabel(f.area ?? null).toLowerCase()}_`, "");
      if (f.description) parts.push(`**Что не так:** ${publicText(f.description)}`, "");
      if (f.evidence) parts.push(codeBlock(f.evidence), "");
      if (f.impact) parts.push(`**Почему это важно:** ${publicText(f.impact)}`, "");
      if (f.locations && f.locations.length > 0) {
        const where = f.locations.map((l) => {
          if (l.kind === "other") return publicText(locationText(l));
          // Line numbers stay with the path; a described place follows it as words.
          if (l.detail && !/^[\d\s,.–-]+$/.test(l.detail)) {
            return `\`${l.target.replace(/`/g, "")}\` (${publicText(l.detail)})`;
          }
          return `\`${locationText(l).replace(/`/g, "")}\``;
        });
        parts.push(`**Где:** ${where.join(", ")}`, "");
      }
      if (f.recommendation) parts.push(`**Что сделать:** ${publicText(f.recommendation)}`, "");
      if (f.verify) parts.push(`**Замечание будет снято, когда:** ${publicText(f.verify)}`, "");
    });
  }

  const resolved = changes.filter((c) => RESOLVED_LABEL[c.newStatus]);
  const notFixed = (extra.kept ?? []).filter((k) => k.fixNotCounted);
  if (resolved.length > 0 || notFixed.length > 0) {
    parts.push("---", "**С прошлой проверки:**");
    for (const c of resolved) parts.push(resolvedLine(c));
    for (const k of notFixed) {
      parts.push(`- ${publicText(k.title)} — не засчитано как исправленное: ${k.reason}`);
    }
    parts.push("");
  }

  return parts.join("\n");
}

/** Short reply after a student's comment; null when nothing was closed or dismissed. */
export function renderReplyComment(changes: StatusChange[], kept: KeptFinding[]): string | null {
  const resolved = changes.filter((c) => RESOLVED_LABEL[c.newStatus]);
  if (resolved.length === 0 && kept.length === 0) return null;
  const parts: string[] = [COMMENT_MARKER, "", "Учёл ответ."];
  if (resolved.length > 0) {
    parts.push("", "**Обновления по находкам:**");
    for (const c of resolved) parts.push(resolvedLine(c));
  }
  if (kept.length > 0) {
    parts.push("", "**Остаются открытыми:**");
    for (const k of kept) {
      parts.push(`- ${publicText(k.title)}${k.reason ? ` — ${publicText(k.reason)}` : ""}`);
    }
  }
  return parts.join("\n");
}

function resolvedLine(c: StatusChange): string {
  if (c.reason === MISSING_FILES_REASON) {
    return `- ${publicText(c.title)} — ${c.newStatus === "pending" ? "закроется после проверки при слиянии" : "закрыто"} (${c.reason})`;
  }
  return `- ${publicText(c.title)} — ${RESOLVED_LABEL[c.newStatus]}${c.reason ? ` (${publicText(c.reason)})` : ""}`;
}

// What the student is told about a finding that stopped being open.
const RESOLVED_LABEL: Partial<Record<FindingStatus, string>> = {
  pending: "исправлено, закроется после слияния в основную ветку",
  closed: "исправлено",
  dismissed: "снято",
};

export interface ReviewOutcome {
  analysisId: number;
  comment: string;
  outcome: "ok" | "partial" | "parse_error";
  summary: string;
  statusChanges: StatusChange[];
  kept: KeptFinding[];
  newerCommit?: boolean;
}

export interface ReviewRunContext {
  isCurrent?: () => boolean;
  validateCurrent?: () => Promise<boolean>;
  stage?: (result: ReviewOutcome) => void;
  fixesFinal?: () => boolean;
  attempt?: number;
  jobId?: number;
  cacheOnly?: boolean;
}

/**
 * Собрать контекст, спросить модель, сохранить находки и вернуть готовый комментарий.
 * Персист (analyses / findings / история статусов) происходит здесь. Каждый разбор
 * записывает потраченные токены — и неудачный тоже, если обращения к модели были.
 */
async function runReview(
  params: ReviewParams,
  prId: number,
  context: ReviewRunContext = {},
): Promise<ReviewOutcome> {
  let selectedMode: string | undefined;
  if (context.jobId !== undefined) {
    const row = getDb().prepare("SELECT json_extract(payload,'$.reviewMode') AS mode FROM review_jobs WHERE id=?").get(context.jobId);
    const mode = typeof row?.mode === "string" ? row.mode : reviewMode();
    selectedMode = mode;
    if (!row?.mode) getDb().prepare("UPDATE review_jobs SET payload=json_set(payload,'$.reviewMode',?) WHERE id=?").run(mode, context.jobId);
    if (mode === "context") return (await import("./context-review")).runContextReview(params, prId, context.jobId, context);
  }
  const { prompt, materials, priorIds, reopenableIds, changed } = await collectReviewContext(params, prId);
  const tokens = emptySpend();
  const spend = (answer: ChatResult) => addSpend(tokens, answer.usage, answer.provider);
  let mode: AnalysisMode = "diff";
  let viewed: string[] | null = null;
  let result: { answer: ChatResult; parsed: ReconcileResult | null } | null = null;
  let agentNote: string | null = null;
  let agentLog: string | null = null;
  if ((selectedMode ?? reviewMode()) === "agent") {
    const attempt = context.attempt ?? 0;
    mode = "agent_fallback";
    if (attempt < MAX_AGENT_ATTEMPTS) {
      const agent = await reviewWithAgent(params, prompt, materials.files, context.isCurrent);
      mergeSpend(tokens, agent.tokens);
      agentLog = agent.log ?? null;
      if ("failure" in agent) {
        agentNote = agent.failure;
      } else {
        result = agent;
        mode = "agent";
        viewed = agent.viewed;
      }
    } else {
      agentNote = `[agent] не запускался: попытка ${attempt + 1}, агент уже запускался ${MAX_AGENT_ATTEMPTS} раза`;
    }
  }
  const record = (
    outcome: "ok" | "parse_error" | "stale" | "error",
    answer: ChatResult | null,
    summary: string | null = null,
  ) =>
    recordAnalysis({
      prId,
      headSha: params.headSha,
      trigger: "commit",
      outcome,
      summary,
      provider: answer?.provider ?? tokens.provider,
      model: answer?.model ?? null,
      materials,
      rawResponse: answer?.content ?? agentNote,
      mode,
      tokensIn: tokens.input,
      tokensOut: tokens.output,
      viewedFiles: viewed,
      // A commit review may ask to re-read the project once the PR reaches the main branch.
      overviewReason: outcome === "ok" ? (result?.parsed?.refreshOverview ?? null) : null,
      agentLog,
    });

  if (!result) {
    // The agent failed on a PR that moved on meanwhile: the fallback would be wasted.
    if (agentNote && context.isCurrent && !context.isCurrent()) {
      if (tokens.input + tokens.output > 0) record("stale", null);
      throw new StaleReviewError();
    }
    const messages: ChatMessage[] = [
      { role: "system", content: reviewPrompt() },
      { role: "user", content: prompt },
    ];
    try {
      // One retry when the answer is not valid JSON: models occasionally wrap or cut it.
      let answer = await chat(messages);
      spend(answer);
      let parsed = parseModelJson(answer.content);
      if (!parsed) {
        answer = await chat(messages);
        spend(answer);
        parsed = parseModelJson(answer.content);
      }
      if (agentNote) answer = { ...answer, content: `${answer.content}\n\n${agentNote}; разбор выполнен по diff` };
      result = { answer, parsed };
    } catch (error) {
      // The job is retried later; what was already spent stays on the record.
      if (tokens.input + tokens.output > 0) record("error", null);
      throw error;
    }
  }
  const { answer, parsed } = result;

  let current = !context.isCurrent || context.isCurrent();
  let fixesFinal = false;
  let finalFixIds: Set<number> | undefined;
  try {
    if (current && context.validateCurrent) current = await context.validateCurrent();
    fixesFinal = context.fixesFinal?.() ?? false;
    if (current && fixesFinal && parsed) finalFixIds = await confirmMergedFixes(
      params, loadOpenFindings(prId).filter((f) => parsed.findings.some((candidate) =>
        candidate.priorId === f.id && candidate.status === "closed")), params.headSha,
    );
  } catch (error) {
    // The model already spent tokens even when subsequent GitHub validation failed.
    record("error", answer, parsed?.summary || null);
    throw error;
  }
  if (!current || (context.isCurrent && !context.isCurrent())) {
    record("stale", answer, parsed?.summary || null);
    throw new StaleReviewError();
  }
  const complete = (outcome: ReviewOutcome): ReviewOutcome => {
    context.stage?.(outcome);
    return outcome;
  };
  return saveReviewResult(() => {
    if (!parsed) {
      // Память не портим; сырой ответ сохранён в разборе и виден руководителю в панели,
      // в публичный PR он не попадает.
      const analysisId = record("parse_error", answer);
      return complete({
        analysisId,
        comment:
          `${COMMENT_MARKER}\n\nРазбор не удался: ответ модели не удалось разобрать. ` +
          "Подробности — у руководителя в панели.",
        outcome: "parse_error",
        summary: "",
        statusChanges: [],
        kept: [],
      });
    }

    const analysisId = record("ok", answer, parsed.summary || null);
    const { statusChanges, kept } = applyReconciliation(prId, analysisId, parsed, {
      allowedPriorIds: priorIds,
      reopenableIds,
      allowNew: true,
      fixesFinal,
      finalFixIds,
      changed,
      branch: params.headRef ?? getPullRequest(prId)?.headRef ?? null,
    });
    afterReviewReconciliation(params, prId, fixesFinal, kept);
    // Findings of other PRs the model only left open go to the list of the rest of the project,
    // not among this PR's findings; so the student sees the whole project without repeats.
    const open = loadOpenFindings(prId).filter((f) => f.status !== "pending");
    const otherPr = new Set(open.filter((f) => f.prNumber !== params.prNumber).map((f) => f.id));
    const untouched = (f: ReconciledFinding) => f.priorId !== null && otherPr.has(f.priorId) && f.status === "open";
    const shown = { ...parsed, findings: parsed.findings.filter((f) => !untouched(f)) };
    return complete({
      analysisId,
      comment: renderComment(shown, statusChanges, { kept }),
      outcome: "ok",
      summary: parsed.summary,
      statusChanges,
      kept,
    });
  });
}

/**
 * Agent runs per commit job. A failed run is not repeated by the queue's backoff: the same job
 * falls back to the diff review, and later attempts (infrastructure failures) skip the agent.
 */
const MAX_AGENT_ATTEMPTS = 2;

/** Shared by legacy and full-diff adapters, inside the reconciliation/outbox transaction. */
export function afterReviewReconciliation(params: ReviewParams, prId: number, fixesFinal: boolean, kept: KeptFinding[]): void {
  if (fixesFinal) overviewAfterMerge(prId, false);
  if (fixesFinal && kept.some(f => f.fixNotCounted)) {
    const project = getProjectByRepo(params.owner, params.repo);
    if (project) startOverview(project.id, "merge");
  }
}

/** `log` — the agent's run step by step, when the agent process got to run. */
type AgentOutcome =
  | { answer: ChatResult; parsed: ReconcileResult | null; tokens: Spend; viewed: string[]; log?: string }
  | { failure: string; tokens: Spend; log?: string };

/**
 * Agent review over a copy of the repository at the PR head, with the new findings checked
 * against the real file text. The raw answer keeps a trailer for the supervisor: what the
 * agent read and which findings the check dropped. A failed run returns `failure` (a trailer
 * line for the raw answer) instead of throwing, so the caller can fall back to the diff review.
 * A run that became stale returns its answer unverified: the caller records it as stale.
 * `tokens` covers the agent and the verification; a process that died is charged what it
 * reported, one that hung — its whole budget (see AgentProcessError).
 */
async function reviewWithAgent(
  params: ReviewParams,
  prompt: string,
  changed: string[],
  isCurrent?: () => boolean,
): Promise<AgentOutcome> {
  try {
    return await withAgentRun(
      params,
      { systemPrompt: `${reviewPrompt()}\n\n${agentRules()}`, userPrompt: prompt, changed },
      async ({ reply, provider, model }, root): Promise<AgentOutcome> => {
        const used = { input: reply.tokensIn, output: reply.tokensOut };
        const tokens = addSpend(emptySpend(), used, provider);
        const usage =
          `шагов: ${reply.steps}, вызовов инструментов: ${reply.toolCalls}, ` +
          `токенов: ${reply.tokensIn}/${reply.tokensOut}`;
        const label = { provider, model: `${model} (agent)`, usage: used };
        const stale = isCurrent !== undefined && !isCurrent();
        const log = reply.transcript;
        if (reply.error) {
          if (stale) {
            return { answer: { ...label, content: `[agent] отменён: ${reply.error}; ${usage}` }, parsed: null, tokens, viewed: reply.viewed, log };
          }
          return { failure: `[agent] сбой: ${reply.error}; ${usage}`, tokens, log };
        }
        const trailer = [
          `[agent] ${usage}`,
          `[agent] прочитано: ${reply.viewed.join(", ") || "—"}`,
          ...(reply.partialCopy ? [`[agent] копия неполная: ${reply.partialCopy}`] : []),
        ];
        const parsed = parseModelJson(reply.text);
        // A stale answer is not applied: returned unverified for the caller to record.
        if (stale) {
          return { answer: { ...label, content: `${reply.text}\n\n${trailer.join("\n")}` }, parsed, tokens, viewed: reply.viewed, log };
        }
        if (!parsed) return { failure: `[agent] ответ не удалось разобрать; ${usage}`, tokens, log };
        const verified = await verifyFindings(parsed, root);
        mergeSpend(tokens, verified.tokens);
        trailer.push(
          verified.checked ? "[verify] находки перепроверены" : "[verify] перепроверка не удалась, находки оставлены",
          ...verified.dropped.map((d) => `[verify] отброшено: ${d.title} — ${d.reason}`),
        );
        return {
          answer: { ...label, content: `${reply.text}\n\n${trailer.join("\n")}` },
          parsed: verified.result,
          tokens,
          viewed: reply.viewed,
          log,
        };
      },
      isCurrent,
    );
  } catch (error) {
    // Download, unpacking or the process itself failed: the caller falls back to the diff review.
    const tokens = emptySpend();
    if (error instanceof AgentProcessError) {
      const { provider } = agentModel();
      addSpend(tokens, error.spent, provider);
    }
    return { failure: `[agent] сбой: ${error instanceof Error ? error.message : String(error)}`, tokens };
  }
}

/**
 * Записать участника/PR и вернуть id pull request в памяти. Проект не создаётся:
 * разбираются только подключённые в управлении проекты (вебхук отсекает
 * остальные), поэтому удалённый проект здесь не воскресает.
 */
function persistPrContext(params: ReviewParams): number {
  const project = getProjectByRepo(params.owner, params.repo);
  if (!project) {
    throw new Error(`Project ${params.owner}/${params.repo} is not connected`);
  }
  if (params.author) {
    upsertParticipant(project.id, params.author);
  }
  const prId = upsertPullRequest(project.id, params.prNumber, {
    author: params.author,
    title: params.title,
    state: params.state ?? "open",
    headSha: params.headSha,
    baseRef: params.baseRef,
    headRef: params.headRef,
    mergedIntoDefault: params.mergedIntoDefault,
  });
  // PRs merged into this PR's branch hand their findings over before it is reviewed.
  if (params.headRef) adoptMergedBranchFindings(prId);
  return prId;
}

/** Timing of the review queue; overridable from the environment. */
export function queueSettings() {
  const num = (name: string, fallback: number) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  return {
    debounceMs: num("REVIEW_DEBOUNCE_MS", 10_000),
    deadlineMs: num("REVIEW_DEADLINE_MS", 30 * 60_000),
    dailyLimit: num("REVIEW_DAILY_LIMIT", 50),
    /** Tokens of model requests in 24 hours, per project and for all; 0 — no limit. */
    ...dailyTokenLimits(),
    retryWindowMs: num("REVIEW_RETRY_WINDOW_MS", 24 * 60 * 60_000),
    concurrency: Math.max(1, num("REVIEW_CONCURRENCY", 1)),
  };
}

/** Where a commit review request comes from. */
export type ReviewSource = "webhook" | "sync" | "rerun" | "restart" | "merge" | "panel";

/** Current head and state of a PR on GitHub — the source of truth outside webhooks. */
async function fetchLivePullRequest(
  params: Pick<ReviewParams, "owner" | "repo" | "prNumber" | "installationId">,
): Promise<ClosedPullRequest> {
  const token = await getInstallationToken(params.installationId);
  return githubRequest<ClosedPullRequest>(
    `/repos/${params.owner}/${params.repo}/pulls/${params.prNumber}`,
    { token },
  );
}

// Persist only the signed command fields needed to re-run the existing authorization and snapshot checks.
export function saveReviewCommand(projectId: number, number: number, installation: number,
  comment: Parameters<typeof requestPullRequestReview>[3]) {
  if (!Number.isSafeInteger(comment.id) || comment.id <= 0 || !comment.user?.login || comment.user.type === "Bot") return;
  getDb().prepare(`INSERT INTO pending_review_commands(comment_id,project_id,pr_number,installation_id,login,association)
    SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM github_events WHERE delivery_id=?)
    ON CONFLICT(comment_id) DO NOTHING`).run(comment.id, projectId, number, installation, comment.user.login,
      comment.author_association ?? null, 'review-command:' + comment.id);
}

export async function drainReviewCommands() {
  if (automaticPrReview() || getConfig().reviewer !== "llm") return;
  const db = getDb();
  const due = db.prepare(`SELECT * FROM pending_review_commands WHERE retry_at <= datetime('now')
    ORDER BY retry_at,comment_id LIMIT 10`).all();
  for (const row of due) {
    const project = getProject(Number(row.project_id));
    if (!project) continue;
    const id = Number(row.comment_id), prNumber = Number(row.pr_number);
    try {
      await withPrLock({ ...project, prNumber }, () => requestPullRequestReview(project, prNumber, Number(row.installation_id),
        { id, user: { login: String(row.login) }, author_association: row.association === null ? undefined : String(row.association) }));
      db.prepare("DELETE FROM pending_review_commands WHERE comment_id=?").run(id);
    } catch (error) {
      // Five retries over 15.5 minutes. NULL leaves a durable diagnostic without polling forever.
      const retry = Number(row.attempts) < 5 ? "+" + 30 * 2 ** Number(row.attempts) + " seconds" : null;
      const reason = error instanceof Error ? error.message.split(" {")[0].slice(0, 200) : "request_failed";
      db.prepare("UPDATE pending_review_commands SET attempts=attempts+1,last_error=?,retry_at=datetime('now',?) WHERE comment_id=?")
        .run(reason, retry, id);
      console.warn(`[queue] review command ${id}: ${retry ?? "retries exhausted"}`, reason);
    }
  }
}

export async function requestPullRequestReview(
  project: { id: number; owner: string; repo: string }, prNumber: number, installationId: number,
  comment: { id: number; user?: { login?: string; type?: string }; author_association?: string },
): Promise<void> {
  if (!Number.isSafeInteger(comment.id) || comment.id <= 0 || !comment.user?.login || comment.user.type === "Bot") return;
  const destination = { owner: project.owner, repo: project.repo, prNumber, installationId };
  const eventKey = `review-command:${comment.id}`;
  if (getDb().prepare("SELECT 1 FROM github_events WHERE delivery_id=?").get(eventKey)) return;
  if (!await isProjectMember({ ...destination, login: comment.user.login, association: comment.author_association })) return;
  const live = await fetchLivePullRequest(destination);
  const prId = upsertPullRequest(project.id, prNumber, {
    author: live.user?.login, title: live.title, headSha: live.head.sha, headRef: live.head.ref, baseRef: live.base.ref,
    state: live.state === "open" ? "open" : live.merged ? "merged" : "closed",
    mergedIntoDefault: live.merged && live.base.ref === live.base.repo.default_branch,
  });
  const unavailable = getProjectByRepo(project.owner, project.repo)?.status !== "active" ? "paused"
    : live.merged ? "merged" : live.state !== "open" ? "closed" : live.draft ? "draft" : undefined;
  const headSha = live.head.sha;
  if (!unavailable && !headSha) throw new Error("Review request has no PR head");
  const snapshot = !unavailable && headSha ? await captureReviewSnapshot({ ...destination, headSha }, live) : undefined;
  const duplicate = snapshot && headSha ? snapshotCandidates(prId, headSha).find(job =>
    job.snapshot?.mergeBase === snapshot.mergeBase) : undefined;
  const retryAt = !unavailable && !duplicate ? requestedReviewLimit(prId) : undefined;
  saveReviewResult(() => {
    if (!recordEventOnce(eventKey, "issue_comment", "review")) return;
    if (!unavailable && headSha) supersedeUnstartedRequests(prId, headSha);
    if (unavailable) enqueueRequestedReviewStatus(prId, destination, { phase: "unavailable", commentId: comment.id, reason: unavailable });
    else if (duplicate) enqueueRequestedReviewStatus(prId, destination, { phase: "duplicate", commentId: comment.id,
      headSha: headSha!, jobId: duplicate.id, reviewKey: duplicate.status === "done" ? duplicate.key ?? undefined : undefined });
    else if (retryAt) enqueueRequestedReviewStatus(prId, destination, { phase: "limit", commentId: comment.id, retryAt });
    else enqueueSnapshotReview(prId, { ...destination, headSha: headSha!, headRef: live.head.ref, baseRef: live.base.ref,
      author: live.user?.login, title: live.title, requestKind: "manual", snapshot, prBody: live.body ?? null });
  });
}

/**
 * Поставить разбор коммита в очередь и создать информационную проверку. Она не
 * ограничивает слияние; итоговое ревью публикуется в PR. Источник:
 * - `webhook` — событие коммита; разбор через задержку (разбирается только последний коммит);
 * - `sync` — сверка с GitHub: только коммиты, по которым задачи ещё не было;
 * - `rerun` — «Re-run» в GitHub: разобрать заново, даже если коммит уже разобран;
 * - `restart` — кнопка в панели: разобрать последний коммит, если он ещё не разобран.
 * Вне вебхука последний коммит берётся из GitHub: запрос по устаревшему коммиту
 * пропускается и не откатывает head в памяти.
 */
export function startCommitReview(params: ReviewParams, source: ReviewSource): Promise<"queued" | "skipped"> {
  return withPrLock(params, () => startCommitReviewLocked(params, source));
}

async function startCommitReviewLocked(
  params: ReviewParams,
  source: ReviewSource,
): Promise<"queued" | "skipped"> {
  if (!automaticPrReview() && source !== "merge") {
    if (source === "panel") {
      const live = await fetchLivePullRequest(params);
      if (!live.head.sha || live.draft || (!live.merged && live.state !== "open")) return "skipped";
      const mergedIntoDefault = live.merged && live.base.ref === live.base.repo.default_branch;
      const current = { ...params, headSha: live.head.sha, headRef: live.head.ref, baseRef: live.base.ref, prBody: live.body ?? null,
        state: live.merged ? "merged" as const : "open" as const, mergedIntoDefault };
      const prId = persistPrContext(current);
      if (mergedIntoDefault && live.merge_commit_sha) {
        const merge = live.merge_commit_sha;
        const db = getDb();
        const prior = db.prepare(`SELECT id,status FROM review_jobs WHERE pull_request_id=? AND kind='commit'
          AND json_extract(payload,'$.mergedCommitSha')=? ORDER BY id DESC LIMIT 1`).get(prId, merge);
        if (prior?.status === "failed") {
          saveReviewResult(() => enqueueSnapshotReview(prId, { ...current, requestKind: "merge", mergedCommitSha: merge }));
          return "queued";
        }
        return "skipped";
      }
      if (live.merged || requestedReviewLimit(prId)) return "skipped";
      const snapshot = await captureReviewSnapshot(current, live);
      if (snapshotCandidates(prId, current.headSha).some(job => job.snapshot?.mergeBase === snapshot.mergeBase)) return "skipped";
      saveReviewResult(() => enqueueSnapshotReview(prId, { ...current, requestKind: "manual", snapshot }));
      return "queued";
    }
    if (source === "webhook" || source === "sync") {
      if (source === "sync") {
        const live = await fetchLivePullRequest(params);
        if (live.state !== "open" || live.head.sha !== params.headSha) return "skipped";
        params = { ...params, headRef: live.head.ref, baseRef: live.base.ref };
      }
      const prId = persistPrContext(params);
      supersedeUnstartedRequests(prId, getPullRequest(prId)?.headSha ?? null);
    }
    return "skipped";
  }
  if (source !== "webhook" && source !== "merge") {
    const live = await fetchLivePullRequest(params);
    if (!live.head.sha || (source !== "restart" && live.head.sha !== params.headSha)) return "skipped";
    if (live.state !== "open" && !((source === "restart" || source === "panel") && live.merged)) return "skipped";
    params = { ...params, headSha: live.head.sha, state: live.merged ? "merged" : "open",
      headRef: live.head.ref, baseRef: live.base.ref,
      mergedIntoDefault: live.merged && live.base.ref === live.base.repo.default_branch };
  }

  // Synchronous from here to the insert: no other event can interleave.
  const prId = persistPrContext(params);
  if (getPullRequest(prId)?.state === "merged" && params.state !== "merged") return "skipped";
  if (hasJobForHead(prId, params.headSha, source !== "sync" && source !== "merge")) {
    return "skipped"; // этот коммит уже в очереди (или, для сверки, уже пробовали)
  }
  // Only "Re-run" in GitHub reviews an already reviewed commit again: a person asked for it
  // explicitly. The panel button restarts only commits without a review.
  if (source !== "rerun" && hasSuccessfulCommitAnalysis(prId, params.headSha)) {
    return "skipped";
  }
  const settings = queueSettings();
  const { jobId } = enqueueCommitJob({
    prId,
    headSha: params.headSha,
    payload: params,
    delayMs: source === "webhook" ? settings.debounceMs : 0,
    deadlineMs: settings.deadlineMs,
    onSupersededCheck: checkRunId => enqueueReviewNotification(prId, {
      owner: params.owner, repo: params.repo, installationId: params.installationId, prNumber: params.prNumber,
      kind: "check", checkRunId, conclusion: "neutral", summary: "Не разобрано: заменён новым коммитом — разбирается последний.",
    }),
  });
  if (jobId === null) return "skipped";
  // A post-merge recovery has no merge check to create or hold open.
  if (params.state === "merged") return "queued";

  let checkRunId: number;
  try {
    checkRunId = await createCheckRun({
      owner: params.owner,
      repo: params.repo,
      headSha: params.headSha,
      installationId: params.installationId,
    });
  } catch {
    // The informational check does not gate the student review or its comment.
    console.warn(`[curator] informational check could not be created for job ${jobId}; review stays queued`);
    return "queued";
  }
  saveReviewResult(() => {
    const status = setJobCheckRun(jobId, checkRunId);
    if (status !== "done" && status !== "superseded" && status !== "failed") return;
    const ok = status === "done" && latestCommitAnalysisOutcome(prId, params.headSha) === "ok";
    enqueueReviewNotification(prId, { owner: params.owner, repo: params.repo, installationId: params.installationId, prNumber: params.prNumber,
      kind: "check", checkRunId, conclusion: ok ? "success" : "neutral",
      summary: ok ? "Разбор изменений завершён." : "Не разобрано: задача завершилась до создания проверки." });
  });
  return "queued";
}

/** A completed review remains advisory and allows merging. */
export async function concludeCheck(
  params: Pick<ReviewParams, "owner" | "repo" | "installationId">,
  checkRunId: number,
  summary: string,
): Promise<boolean> {
  return concludeCheckRun({
    owner: params.owner,
    repo: params.repo,
    checkRunId,
    conclusion: "success",
    output: { title: "Разбор выполнен", summary },
    installationId: params.installationId,
  });
}

/** The informational check is complete, but there is no successful review yet. */
export async function concludeUnreviewedCheck(
  params: Pick<ReviewParams, "owner" | "repo" | "installationId">,
  checkRunId: number,
  summary: string,
): Promise<boolean> {
  return concludeCheckRun({
    owner: params.owner,
    repo: params.repo,
    checkRunId,
    conclusion: "neutral",
    output: { title: "Не разобрано", summary },
    installationId: params.installationId,
  });
}

/** A closed PR as GitHub describes it (webhook payload or GET pulls/N). */
export interface ClosedPullRequest {
  number: number;
  state: string;
  merged: boolean;
  author_association?: string;
  draft?: boolean;
  title?: string | null;
  body?: string | null;
  user?: { login: string } | null;
  head: { ref: string; sha?: string };
  base: { sha?: string; ref: string; repo: { default_branch: string; private?: boolean } };
  merge_commit_sha?: string | null;
  commits?: number;
}

async function ensureMergedReview(prId: number, params: ReviewParams, data: ClosedPullRequest): Promise<void> {
  const db = getDb(), merge = data.merge_commit_sha;
  if (!merge) throw new Error("Merged pull request has no merge commit");
  const existing = db.prepare(`SELECT 1 FROM review_jobs WHERE pull_request_id=? AND kind='commit'
    AND (json_extract(payload,'$.mergedCommitSha')=? OR json_extract(payload,'$.coveredMergeSha')=?)`).get(prId, merge, merge);
  if (existing) return;
  const canReuse = (job: ReturnType<typeof snapshotCandidates>[number]) => job.reconciled !== 0 &&
    (job.status === "done" ? job.outcome === "ok" : job.requestKind === "manual" || job.status === "queued");
  const candidates = snapshotCandidates(prId, params.headSha).filter(job => job.snapshot && canReuse(job));
  let snapshot: ReviewSnapshot | undefined;
  try {
    if (candidates.length) {
      snapshot = await captureMergedReviewSnapshot(params, data);
      for (const candidate of candidates) {
        if (!await reviewSnapshotCovers(params, candidate.snapshot!, snapshot)) continue;
        const covered = saveReviewResult(() => {
          const current = snapshotCandidates(prId, params.headSha).find(job => job.id === candidate.id);
          if (!current || !canReuse(current)) return false;
          db.prepare(`UPDATE review_jobs SET payload=json_set(payload,'$.coveredMergeSha',?),
            run_after=CASE WHEN status='queued' AND note='budget-wait' THEN datetime('now') ELSE run_after END WHERE id=?`)
            .run(merge, current.id);
          if (!current.requestKind && current.status === "queued") db.prepare(`UPDATE review_jobs
            SET payload=json_set(payload,'$.requestKind','manual','$.snapshot',json(?),'$.reviewMode','context') WHERE id=?`)
            .run(JSON.stringify(current.snapshot), current.id);
          if (current.status !== "done") enqueueSnapshotReview(prId, {
            ...params, requestKind: "merge", mergedCommitSha: merge, snapshot, coveredByJobId: current.id,
          });
          return true;
        });
        if (covered) return;
      }
    }
  } catch (error) {
    console.warn(`[curator] could not reuse review for merged PR #${params.prNumber}:`, error instanceof Error ? error.message : error);
  }
  saveReviewResult(() => enqueueSnapshotReview(prId, { ...params, requestKind: "merge", mergedCommitSha: merge, snapshot }));
}

/** The PR reached the main branch: queue the overview its review asked for, if any. */
function overviewAfterMerge(prId: number, firstWork: boolean): void {
  const pr = getPullRequest(prId);
  const reason = (pr ? takeOverviewRequest(prId) : null) ?? (firstWork ? "первый код или данные в проекте" : null);
  if (pr && reason) {
    console.log(`[curator] PR #${pr.number} merged, re-reading the project: ${reason}`);
    startOverview(pr.projectId, "merge");
  }
}

/**
 * A PR was closed: remember its final state and branches, settle its findings (see
 * recordPullRequestClosed) and, if it was not merged, drop its waiting review — its code
 * never lands. Merged into the main branch, the overview its review asked for is queued and the
 * project memory moves on to the merge commit. Without `pr` the PR is fetched from GitHub (a close event
 * that was missed).
 */
export function handlePullRequestClosed(
  project: { id: number; owner: string; repo: string }, number: number, installationId: number,
): Promise<void> {
  return withPrLock({ ...project, prNumber: number }, () => handlePullRequestClosedLocked(project, number, installationId));
}

async function handlePullRequestClosedLocked(
  project: { id: number; owner: string; repo: string },
  number: number,
  installationId: number,
): Promise<void> {
  const data =
    await githubRequest<ClosedPullRequest>(`/repos/${project.owner}/${project.repo}/pulls/${number}`, {
      token: await getInstallationToken(installationId),
    });
  if (data.state === "open") return;
  const mergedIntoDefault = data.merged && data.base.ref === data.base.repo.default_branch;
  const prId = upsertPullRequest(project.id, number, {
    author: data.user?.login ?? null,
    title: data.title ?? null,
    state: data.merged ? "merged" : "closed",
    // The commit that was merged: its review decides whether the project is re-read.
    headSha: data.head.sha ?? null,
    baseRef: data.base.ref,
    headRef: data.head.ref,
    mergedIntoDefault,
  });
  if (!automaticPrReview()) {
    if (mergedIntoDefault && data.head.sha && !data.draft && getConfig().reviewer === "llm" &&
        getProjectByRepo(project.owner, project.repo)?.status === "active" &&
        await isProjectMember({ ...project, installationId, login: data.user?.login, association: data.author_association })) {
      await ensureMergedReview(prId, { ...project, prNumber: number, installationId, headSha: data.head.sha,
        headRef: data.head.ref, baseRef: data.base.ref, author: data.user?.login, title: data.title,
        state: "merged", mergedIntoDefault: true, prBody: data.body ?? null }, data);
    }
    supersedeUnstartedRequests(prId, data.merged ? data.head.sha ?? null : null);
  }
  const pending = pendingPrFixes(prId);
  const confirmed = mergedIntoDefault && data.head.sha
    ? await confirmMergedFixes({ owner: project.owner, repo: project.repo, prNumber: number, installationId },
      pending.filter((f) => f.headSha === data.head.sha), data.head.sha, data)
    : new Set<number>();
  recordPullRequestClosed(prId, !data.merged ? "closed" : mergedIntoDefault ? "merged-default" : "merged-other", confirmed);
  if (mergedIntoDefault && pending.some((f) => !confirmed.has(f.id))) startOverview(project.id, "merge");
  if (mergedIntoDefault) {
    // Checked before the memory moves on to the merge commit.
    const firstWork = await bringsFirstWork(project, number, installationId).catch((error) => {
      console.warn(`[curator] ${project.owner}/${project.repo}: first code of PR #${number} not checked:`, error);
      return false;
    });
    overviewAfterMerge(prId, firstWork);
    if (data.merge_commit_sha) {
      await advanceMemory(project, data.merge_commit_sha, installationId).catch((error) =>
        console.warn(`[curator] memory of ${project.owner}/${project.repo} not advanced:`, error),
      );
    }
  }
  if (data.merged) {
    if (!automaticPrReview()) return;
    if (!data.head.sha || data.draft || getConfig().reviewer !== "llm") return;
    if (getProjectByRepo(project.owner, project.repo)?.status !== "active") return;
    const member = await isProjectMember({
      owner: project.owner, repo: project.repo, installationId,
      login: data.user?.login, association: data.author_association,
    });
    if (!member) return;
    await startCommitReview({
      owner: project.owner, repo: project.repo, installationId, prNumber: number,
      headSha: data.head.sha, headRef: data.head.ref, baseRef: data.base.ref,
      author: data.user?.login, title: data.title, state: "merged", mergedIntoDefault,
    }, "merge");
    return;
  }
  supersedeCommitJobs(prId, checkRunId => enqueueReviewNotification(prId, {
    owner: project.owner, repo: project.repo, installationId, prNumber: number,
    kind: "check", checkRunId, conclusion: "neutral", summary: "Pull request закрыт без слияния — разбор не нужен.",
  }));
}

/** The PR moved on (new commit) or was closed without merge while it was being reviewed. */
export class StaleReviewError extends Error {
  constructor() {
    super("Pull request changed during the review");
  }
}

/** The review comment was published; retry only the GitHub check update. */
export class CheckUpdateError extends Error {
  constructor(cause: unknown) {
    super("Failed to conclude the published review check", { cause });
  }
}

/** Equal Git blobs are conservative evidence that the reviewed fix survived merging.
 * Unavailable or changed evidence needs a main-branch overview instead of closing a finding. */
export async function confirmMergedFixes(
  params: Pick<ReviewParams, "owner" | "repo" | "prNumber" | "installationId" | "mergedCommitSha">,
  findings: PriorFinding[], headSha: string, live?: ClosedPullRequest,
): Promise<Set<number>> {
  const confirmed = new Set<number>();
  if (findings.length === 0) return confirmed;
  const pr = live ?? await fetchLivePullRequest(params);
  if (!pr.merged || pr.head.sha !== headSha || pr.base.ref !== pr.base.repo.default_branch || !pr.merge_commit_sha) return confirmed;
  const token = await getInstallationToken(params.installationId);
  const branchPath = `/repos/${params.owner}/${params.repo}/branches/${encodeURIComponent(pr.base.repo.default_branch)}`;
  let observedMain: string;
  try {
    observedMain = (await githubRequest<{ commit: { sha: string } }>(branchPath, { token })).commit.sha;
  } catch {
    return confirmed;
  }
  // A failed /contents request cannot prove absence. Load at most one complete tree per revision.
  const trees = new Map<string, Promise<Set<string> | null>>();
  const absent = async (path: string, ref: string) => {
    if (!trees.has(ref)) trees.set(ref, githubRequest<{ truncated: boolean; tree: { path: string }[] }>(
      `/repos/${params.owner}/${params.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, { token },
    ).then(t => t.truncated === false && Array.isArray(t.tree) && t.tree.every(e => typeof e.path === "string")
      ? new Set(t.tree.map(e => e.path)) : null).catch(() => null));
    return (await trees.get(ref))?.has(path) === false;
  };
  const cache = new Map<string, Promise<string | null>>();
  const blob = (path: string, ref: string) => {
    const key = `${ref}:${path}`;
    if (!cache.has(key)) cache.set(key, githubRequest<{ type?: string; sha?: string }>(
      `/repos/${params.owner}/${params.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`,
      { token },
    ).then((file) => file.type === "file" && file.sha ? file.sha : null).catch(() => null));
    return cache.get(key)!;
  };
  for (const finding of findings) {
    if (finding.locations.length === 0 || finding.locations.some((l) => l.kind !== "file")) continue;
    let same = true;
    for (const path of new Set(finding.locations.map((l) => l.target))) {
      const refs = [params.mergedCommitSha === pr.merge_commit_sha ? pr.merge_commit_sha : headSha, pr.merge_commit_sha, observedMain];
      const change = finding.pathChanges?.find(c => c.from === path);
      if (change) {
        if (!(await Promise.all(refs.map(ref => absent(path, ref)))).every(Boolean)) { same = false; break; }
        if (change.to === null) continue;
      }
      const [before, after, current] = await Promise.all(refs.map(ref => blob(change?.to ?? path, ref)));
      if (!before || before !== after || before !== current) { same = false; break; }
    }
    if (same) confirmed.add(finding.id);
  }
  try {
    const latest = await githubRequest<{ commit: { sha: string } }>(branchPath, { token });
    if (latest.commit.sha !== observedMain) confirmed.clear();
  } catch {
    confirmed.clear();
  }
  return confirmed;
}

async function validateReviewHead(params: ReviewParams, prId: number): Promise<boolean> {
  return withPrLock(params, async () => {
    const pr = await fetchLivePullRequest(params);
    const current = getPullRequest(prId);
    if (!current || current.headSha !== params.headSha) return false;
    if (pr.head.sha !== params.headSha || (pr.state !== "open" && !pr.merged)) return false;
    persistPrContext({ ...params, state: pr.merged ? "merged" : "open",
      mergedIntoDefault: pr.merged && pr.base.ref === pr.base.repo.default_branch });
    return true;
  });
}

async function publishStagedResult(params: Pick<ReviewParams, "owner" | "repo" | "prNumber" | "installationId">, jobId: number) {
  const publication = stagedJobPublication(jobId);
  if (!publication) throw new Error(`Job ${jobId} has no saved publication`);
  await postIssueCommentOnce({ ...params, issueNumber: params.prNumber,
    key: publication.key, body: publication.body });
  setJobPublishedAnalysis(jobId, publication.analysisId, publication.body);
  const { loadPipelineJob, patchPipelineJob } = await import("./pipeline-job");
  if (loadPipelineJob(jobId).quality) {
    patchPipelineJob(jobId, { delivery: "delivered" });
    const { getAnalysisDiagnostics, saveAnalysisDiagnostics } = await import("./diagnostics");
    saveAnalysisDiagnostics(publication.analysisId, { ...getAnalysisDiagnostics(publication.analysisId), delivery: "delivered" });
  }
  return publication;
}

/**
 * Выполнить разбор коммита из очереди: разбор, комментарий, завершение проверки. Если head
 * PR сменился или PR закрыт без слияния, результат не применяется — StaleReviewError. Если
 * Для слитого PR закрытие исправлений требует подтверждения файлов в результате слияния.
 */
export async function executeCommitJob(
  params: ReviewParams,
  prId: number,
  jobId: number,
  attempt = 0,
  cacheOnly = false,
): Promise<void> {
  const isCurrent = () => {
    const pr = getPullRequest(prId);
    return pr !== null && pr.headSha === params.headSha && pr.state !== "closed";
  };
  if (!stagedJobPublication(jobId)) {
    // Deployed version 17 did not save a publication before POST. Recover its
    // ambiguous successful POSTs before considering a new analysis or stale head.
    const legacy = await findIssueComment({ ...params, issueNumber: params.prNumber, key: `review-${jobId}` });
    if (legacy !== null) {
      const analysis = latestCommitAnalysis(prId, params.headSha);
      if (!analysis) throw new Error(`Published review of job ${jobId} has no analysis`);
      stageJobPublication(jobId, analysis.id, `review-${jobId}`, legacy);
    }
  }
  if (!stagedJobPublication(jobId) && !params.requestKind && !isCurrent()) throw new StaleReviewError();
  const stage = (result: ReviewOutcome) => {
    const project = getProjectByRepo(params.owner, params.repo);
    const issue = project && (result.outcome === "ok" || result.outcome === "partial") ? projectFindingsIssueNumber(project.id) : null;
    const current = getPullRequest(prId);
    const version = params.requestKind === "merge" ? `\n\nКоммит слияния \`${params.mergedCommitSha?.slice(0, 7)}\`.`
      : params.requestKind === "manual" ? `\n\nПроверено до \`${params.headSha.slice(0, 7)}\`.` + (result.newerCommit || current?.headSha !== params.headSha
        ? ` Более свежие коммиты не проверены.${current?.state === "open" ? " Для проверки текущей версии напишите `/review`." : ""}` : "") : "";
    const partial = params.requestKind && result.outcome === "partial" ? "\n\nРазбор частичный." : "";
    const body = result.comment.trimEnd() + partial + version + (issue === null ? "" : `\n\n[Открытые замечания проекта](https://github.com/${params.owner}/${params.repo}/issues/${issue})`);
    stageJobPublication(jobId, result.analysisId, `review-${jobId}`, body);
  };
  if (!stagedJobPublication(jobId)) {
    await runReview(params, prId, {
      isCurrent: params.requestKind ? undefined : isCurrent,
      validateCurrent: params.requestKind ? undefined : () => validateReviewHead(params, prId),
      fixesFinal: () => getPullRequest(prId)?.mergedIntoDefault ?? false,
      stage,
      attempt,
      jobId,
      cacheOnly,
    });
  }
  const { outcome } = await publishStagedResult(params, jobId);
  const reviewed = getPullRequest(prId);
  if (reviewed?.state === "merged" && !reviewed.mergedIntoDefault) recordPullRequestClosed(prId, "merged-other");
  // The comment is out: a failed check update retries without another model call or comment.
  const checkRunId = getJobCheckRun(jobId);
  if (checkRunId !== null) {
    const conclude = outcome === "ok" ? concludeCheck : concludeUnreviewedCheck;
    const summary = outcome === "ok" ? "Разбор изменений завершён." : outcome === "partial"
      ? "Подтверждённые замечания опубликованы в комментарии к PR." : "Не разобрано: ответ модели не удалось разобрать.";
    try {
      await conclude(params, checkRunId, summary);
    } catch (error) {
      throw new CheckUpdateError(error);
    }
  }
}

/**
 * Разбор не удался за всё окно повторов: записать сбой (виден в панели) и сообщить в PR.
 */
export async function reportReviewFailure(params: ReviewParams, prId: number, jobId: number): Promise<void> {
  recordAnalysis({
    prId,
    headSha: params.headSha,
    trigger: "commit",
    outcome: "error",
  });
  await postIssueCommentOnce({
    ...params,
    issueNumber: params.prNumber,
    key: `review-${jobId}`,
    body: `${COMMENT_MARKER}\n\nНе удалось выполнить разбор изменений: сервис анализа был ` +
      "недоступен. Руководитель видит это в панели и может перезапустить разбор.",
  });
}
