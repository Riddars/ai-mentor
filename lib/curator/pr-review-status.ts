import { parseDbDate } from "@/lib/format";
import type { UnreviewedPr } from "./store";

const moscowTime = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Europe/Moscow", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
});

type ReviewStatusView = { label: string; nextAttempt?: { iso: string; text: string } };

export function prReviewStatus(
  job: Pick<UnreviewedPr, "status" | "note" | "nextRunAt" | "nextStep">, projectPaused: boolean, now = Date.now(),
): ReviewStatusView {
  if (job.status === "failed") return { label: "разбор не удался" };
  if (job.status === "done") return { label: "ответ модели не удалось разобрать" };
  if (job.status === "superseded") return { label: "заменён новой задачей" };

  if (job.status === "running") return {
    label: job.nextStep === "check" ? "обновляется проверка в GitHub"
      : job.nextStep === "publish" ? "публикуется результат" : "идёт разбор",
  };
  if (job.nextStep === "review" && projectPaused) return { label: "проект на паузе" };
  if (job.note === "pipeline-blocked") return { label: "ожидает изменения настроек сервиса" };

  let label = "разбор в очереди";
  if (job.note === "check-retry" || job.nextStep === "check") label = "обновление проверки GitHub в очереди";
  else if (job.nextStep === "publish") label = "результат сохранён, публикация в очереди";
  else if (job.note === "budget-wait" || job.note === "budget") label = "ожидает бюджета";
  else if (job.note === "limit") label = "ожидает освобождения дневного лимита";
  else if (job.note === "deadline") label = "не успел вовремя, разбор в очереди";

  const at = parseDbDate(job.nextRunAt);
  return at && at.getTime() > now
    ? { label, nextAttempt: { iso: at.toISOString(), text: `${moscowTime.format(at)} МСК` } }
    : { label };
}
