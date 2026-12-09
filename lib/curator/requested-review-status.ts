import { getDb } from "@/lib/db";
import { parseDbDate } from "@/lib/format";
import { githubRequest } from "@/lib/github/api";
import { getInstallationToken } from "@/lib/github/auth";
import { findIssueCommentRecord, postIssueCommentOnce } from "@/lib/github/comments";
import { enqueueReviewNotification, type RequestedReviewStatus, type ReviewNotification, type ReviewNotificationDestination } from "./notification-outbox";

type StatusNotification = Extract<ReviewNotification, { kind: "request-status" }>;

export function enqueueRequestedReviewStatus(
  prId: number, { owner, repo, installationId, prNumber }: ReviewNotificationDestination, status: RequestedReviewStatus,
): void {
  enqueueReviewNotification(prId, { kind: "request-status", owner, repo, installationId, prNumber, status });
}

const moscow = { timeZone: "Europe/Moscow" };
const retryDay = new Intl.DateTimeFormat("ru-RU", { ...moscow, day: "numeric", month: "long" });
const retryTime = new Intl.DateTimeFormat("ru-RU", { ...moscow, hour: "2-digit", minute: "2-digit" });

function retryDate(value: string) {
  const date = parseDbDate(value) ?? new Date(value);
  return date.getTime() > Date.now() ? { day: retryDay.format(date), time: retryTime.format(date) } : null;
}

function budgetMessage(value: string) {
  const date = retryDate(value);
  return date
    ? `Разбор ждёт бюджета. Следующая попытка — ${date.day} в ${date.time} МСК. Повторять \`/review\` не нужно.`
    : "Разбор ждёт бюджета. Curator повторит попытку автоматически. Повторять `/review` не нужно.";
}

const blocked = "Разбор приостановлен. Curator продолжит после восстановления сервиса. Повторять `/review` не нужно.";
const queued = "Разбор поставлен в очередь. Результат появится здесь.";

function jobState(prId: number, jobId?: number) {
  if (!jobId) return undefined;
  return getDb().prepare(`SELECT status, note, run_after AS retryAt, publication_key AS reviewKey
    FROM review_jobs WHERE id=? AND pull_request_id=?`).get(jobId, prId) as
    { status: string; note: string | null; retryAt: string; reviewKey: string | null } | undefined;
}

export async function deliverRequestedReviewStatus(effect: StatusNotification, prId: number): Promise<void> {
  const { status, owner, repo, installationId, prNumber } = effect;
  const comment = { owner, repo, installationId, issueNumber: prNumber };
  if ("commentId" in status) {
    const key = `request-${status.commentId}`;
    let body: string;
    if (status.phase === "limit") {
      const date = retryDate(status.retryAt);
      const next = date ? `Снова запросить ревью можно ${date.day} после ${date.time} МСК.` : "Теперь можно снова написать `/review`.";
      body = `Для этого PR использованы все 5 ручных разборов за 24 часа. ${next}`;
    } else if (status.phase === "unavailable") {
      body = {
        closed: "Этот PR закрыт без слияния. Чтобы запросить разбор, откройте его снова.",
        merged: "Этот PR уже слит. Статус проверки после слияния — в комментариях к этому PR.",
        draft: "PR пока черновик. Переведите его в готовый к ревью и напишите `/review` снова.",
        paused: "Проект на паузе. После возобновления напишите `/review` снова.",
      }[status.reason];
    } else {
      const job = jobState(prId, status.jobId);
      const reviewKey = status.reviewKey ?? (job?.status === "done" ? job.reviewKey : null);
      if (reviewKey) {
        const result = await findIssueCommentRecord({ ...comment, key: reviewKey });
        body = result?.id
          ? `Этот коммит уже проверен. [Результат](https://github.com/${owner}/${repo}/pull/${prNumber}#issuecomment-${result.id}).`
          : "Этот коммит уже проверен. Результат опубликован в этом PR.";
      } else if (job?.status === "running") body = `Разбор коммита \`${status.headSha.slice(0, 7)}\` уже идёт. Результат появится здесь.`;
      else if (job?.note === "budget-wait" || job?.note === "budget") body = budgetMessage(job.retryAt);
      else if (job?.note === "pipeline-blocked") body = blocked;
      else if (job?.status === "queued") body = queued;
      else body = "Разбор этой версии уже был запрошен. Смотрите последний статус в этом PR.";
    }
    await postIssueCommentOnce({ ...comment, key, body });
    return;
  }

  const key = `request-job-${status.jobId}`;
  const shortSha = status.headSha.slice(0, 7);
  const body = {
    queued,
    "merge-queued": "Поставил изменения в очередь на проверку после слияния. Результат появится здесь.",
    started: `Разбор коммита \`${shortSha}\` начался. Результат появится здесь.`,
    blocked,
    budget: status.phase === "budget" ? budgetMessage(status.retryAt) : "",
    "limit-wait": status.phase === "limit-wait" ? (() => {
      const date = retryDate(status.retryAt);
      return `Разбор ждёт обновления дневного лимита.${date ? ` Следующая попытка — ${date.day} в ${date.time} МСК.` : ""} Повторять \`/review\` не нужно.`;
    })() : "",
    completed: "Разбор завершён. Результат опубликован в этом PR.",
    partial: "Частичный разбор опубликован в этом PR.",
    superseded: "Разбор этой версии отменён. Чтобы проверить текущую версию, напишите `/review`.",
    failed: "Разбор не завершился. Автоматических попыток больше не будет. Чтобы попробовать снова, напишите `/review`.",
    "merge-failed": "Разбор после слияния не завершился. Автоматических попыток больше не будет. Сообщите руководителю проекта.",
    "merge-followup": "Этот разбор не завершился. Изменения в основной ветке будут проверены отдельно.",
  }[status.phase];
  const previous = await findIssueCommentRecord({ ...comment, key });
  if (previous?.id) {
    const withMarker = `${body}\n\n<!-- ai-curator-once:${key} -->`;
    if (previous.body === withMarker) return;
    await githubRequest(`/repos/${owner}/${repo}/issues/comments/${previous.id}`, {
      method: "PATCH", token: await getInstallationToken(installationId), body: { body: withMarker },
    });
  } else if (!previous && status.phase !== "completed" && status.phase !== "partial") {
    await postIssueCommentOnce({ ...comment, key, body });
  }
}
