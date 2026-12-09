import { getDb } from "@/lib/db";

export type ReviewNotificationDestination = { owner: string; repo: string; installationId: number; prNumber: number };
export type RequestedReviewStatus =
  | { phase: "queued" | "merge-queued" | "started" | "blocked" | "completed" | "partial" | "superseded" | "failed" | "merge-failed" | "merge-followup"; jobId: number; headSha: string }
  | { phase: "budget" | "limit-wait"; jobId: number; headSha: string; retryAt: string }
  | { phase: "limit"; commentId: number; retryAt: string }
  | { phase: "unavailable"; commentId: number; reason: "closed" | "merged" | "draft" | "paused" }
  | { phase: "duplicate"; commentId: number; headSha: string; jobId?: number; reviewKey?: string };

export type ReviewNotification = ReviewNotificationDestination & (
  | { kind: "ack-pr" }
  | { kind: "check"; checkRunId: number; conclusion: "neutral" | "success"; summary: string }
  | { kind: "request-status"; status: RequestedReviewStatus }
);

export function enqueueReviewNotification(prId: number, effect: ReviewNotification): void {
  if (effect.kind === "request-status") {
    const status = effect.status;
    const isProgress = !("commentId" in status);
    const key = isProgress ? `request-job:${status.jobId}` : `request:${status.commentId}`;
    getDb().prepare(`INSERT INTO review_notifications(pull_request_id, effect_key, payload)
      VALUES (?, ?, ?)
      ON CONFLICT(pull_request_id, effect_key) DO UPDATE SET payload=excluded.payload,
        sent_at=NULL, run_after=unixepoch(), attempts=0
      WHERE ? AND review_notifications.payload != excluded.payload`)
      .run(prId, key, JSON.stringify(effect), Number(isProgress));
    return;
  }
  const key = effect.kind === "check" ? `check:${effect.checkRunId}` : "pr";
  getDb().prepare(`INSERT INTO review_notifications(pull_request_id, effect_key, payload)
    VALUES (?, ?, ?) ON CONFLICT(pull_request_id, effect_key) DO NOTHING`).run(prId, key, JSON.stringify(effect));
}

type Claimed = { id: number; prId: number; payload: string; attempts: number; lease: number };

/** A separate, crash-safe queue. A conditional lease also prevents two workers claiming a row. */
export async function drainReviewNotifications(deliver: (effect: ReviewNotification, prId: number) => Promise<void>): Promise<void> {
  const db = getDb();
  const claim = db.prepare(`UPDATE review_notifications SET lease_until=unixepoch()+600, attempts=attempts+1
    WHERE id=(SELECT id FROM review_notifications WHERE sent_at IS NULL AND run_after<=unixepoch()
      AND lease_until<=unixepoch() ORDER BY run_after, id LIMIT 1)
    RETURNING id, pull_request_id AS prId, payload, attempts, lease_until AS lease`);
  const finish = db.prepare(`UPDATE review_notifications SET sent_at=CASE WHEN payload=? THEN unixepoch() ELSE NULL END,
    lease_until=0 WHERE id=? AND lease_until=?`);
  const later = db.prepare(`UPDATE review_notifications SET run_after=CASE WHEN payload=? THEN unixepoch()+? ELSE unixepoch() END,
    lease_until=0 WHERE id=? AND lease_until=?`);
  const tasks = Array.from({ length: 4 }, async () => {
    const row = claim.get() as Claimed | undefined;
    if (!row) return;
    try {
      const effect = JSON.parse(row.payload) as ReviewNotification | { kind: "ack-comment" };
      // Older versions queued replies here. Retire them without contacting GitHub.
      if (effect.kind !== "ack-comment") await deliver(effect, row.prId);
      finish.run(row.payload, row.id, row.lease);
    } catch {
      later.run(row.payload, Math.min(3600, 60 * 2 ** Math.min(6, row.attempts - 1)), row.id, row.lease);
      console.warn(`[notifications] delivery ${row.id} attempt ${row.attempts} will retry`);
    }
  });
  await Promise.all(tasks);
}
