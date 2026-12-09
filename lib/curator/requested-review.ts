import { getDb } from "@/lib/db";
import { ExecutionBudgetError } from "@/lib/llm/execution";
import { enqueueRequestedReviewStatus } from "./requested-review-status";
import type { ReviewParams } from "./review";
import type { ReviewSnapshot } from "./pr-full-diff";
import { finishJob, saveReviewResult } from "./store";

const DAY_MS = 24 * 60 * 60 * 1000;
const REQUEST_LIMIT = 5;

export function reviewCommand(body: unknown): boolean {
  return typeof body === "string" && body.trim() === "/review";
}

export function requestedReviewLimit(prId: number, now = Date.now()): string | undefined {
  const row = getDb().prepare(`SELECT json_extract(payload,'$.requestStartedAt') AS started
    FROM review_jobs WHERE pull_request_id=? AND kind='commit'
    AND json_extract(payload,'$.requestCharged')=1 AND json_extract(payload,'$.requestStartedAt')>?
    ORDER BY started DESC LIMIT 1 OFFSET ?`).get(prId, now - DAY_MS, REQUEST_LIMIT - 1);
  return typeof row?.started === "number" ? new Date(row.started + DAY_MS).toISOString() : undefined;
}

export function startRequestedModel(jobId: number, admit?: () => void): void {
  const db = getDb();
  const row = db.prepare(`SELECT pr.id AS prId,pr.head_sha AS head,pr.state,j.payload
    FROM review_jobs j JOIN pull_requests pr ON pr.id=j.pull_request_id WHERE j.id=? AND j.status='running'`).get(jobId);
  const params = row ? JSON.parse(String(row.payload)) as ReviewParams : null;
  if (row && params?.requestKind === "manual" && !params.requestStartedAt && (row.head !== params.headSha || row.state === "closed")) {
    throw new ExecutionBudgetError("superseded");
  }
  admit?.();
  if (!row || !params?.requestKind) return;
  saveReviewResult(() => {
    if (!params.requestStartedAt) db.prepare("UPDATE review_jobs SET payload=json_set(payload,'$.requestStartedAt',?,'$.requestCharged',?) WHERE id=?")
      .run(Date.now(), Number(params.requestKind === "manual" && !params.coveredMergeSha), jobId);
    enqueueRequestedReviewStatus(Number(row.prId), params, { phase: "started", jobId, headSha: params.mergedCommitSha ?? params.headSha });
  });
}

type SnapshotCandidate = {
  id: number;
  status: string;
  requestKind: "manual" | null;
  outcome: string | null;
  reconciled: number | null;
  key: string | null;
  snapshot: ReviewSnapshot | null;
};

export function snapshotCandidates(prId: number, headSha: string): SnapshotCandidate[] {
  const rows = getDb().prepare(`SELECT j.id,j.status,a.outcome,j.publication_key AS key,json_extract(j.payload,'$.requestKind') AS requestKind,
    json_extract(j.payload,'$.contextPipeline.reconciled') AS reconciled,
    COALESCE(json_extract(j.payload,'$.snapshot'),json_extract(j.payload,'$.contextPipeline.revisions')) AS snapshot
    FROM review_jobs j LEFT JOIN analyses a ON a.id=j.published_analysis_id
    WHERE j.pull_request_id=? AND j.kind='commit' AND j.head_sha=?
    AND json_extract(j.payload,'$.requestKind') IS NOT 'merge'
    AND (j.status IN ('queued','running') OR (j.status='done' AND a.outcome IN ('ok','partial')))
    ORDER BY j.id DESC`).all(prId, headSha);
  return rows.map(row => ({ ...row, snapshot: typeof row.snapshot === "string" ? JSON.parse(row.snapshot) : null })) as SnapshotCandidate[];
}

export function enqueueSnapshotReview(prId: number, params: ReviewParams): number {
  const row = getDb().prepare(`INSERT INTO review_jobs (pull_request_id,kind,head_sha,payload,run_after,deadline_at)
    VALUES (?,'commit',?,?,datetime('now'),datetime('now')) RETURNING id`)
    .get(prId, params.headSha, JSON.stringify({ ...params, reviewMode: "context" }));
  const jobId = Number(row?.id);
  if (!params.coveredByJobId) enqueueRequestedReviewStatus(prId, params, {
    phase: params.requestKind === "merge" ? "merge-queued" : "queued", jobId, headSha: params.headSha,
  });
  return jobId;
}

export function supersedeUnstartedRequests(prId: number, headSha: string | null): void {
  const db = getDb();
  const jobs = db.prepare(`SELECT id,head_sha AS headSha,payload FROM review_jobs
    WHERE pull_request_id=? AND kind='commit' AND status='queued' AND publication_key IS NULL
    AND json_extract(payload,'$.requestKind')='manual' AND json_extract(payload,'$.requestStartedAt') IS NULL
    AND (? IS NULL OR head_sha<>?)`).all(prId, headSha, headSha);
  saveReviewResult(() => {
    for (const job of jobs) {
      const id = Number(job.id);
      finishJob(id, "superseded");
      enqueueRequestedReviewStatus(prId, JSON.parse(String(job.payload)), { phase: "superseded", jobId: id, headSha: String(job.headSha) });
    }
  });
}
