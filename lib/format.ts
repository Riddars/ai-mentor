import type { Role } from "@/lib/auth";
import type { FindingStatus } from "@/lib/curator/store";
import {
  SEVERITIES,
  type FindingArea,
  type FindingLocation,
  type Severity,
} from "@/lib/curator/finding";

/** SQLite's "YYYY-MM-DD HH:MM:SS" (UTC) → Date; null when missing or malformed. */
export function parseDbDate(iso: string | null): Date | null {
  if (!iso) return null;
  const d = new Date(iso.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? null : d;
}

export function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}

/** "сегодня" / "вчера" / "N дней назад" / "D month YYYY". */
export function relativeDate(iso: string | null): string {
  const date = parseDbDate(iso);
  if (!date) return "—";
  const startOfDay = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86_400_000);
  if (dayDiff === 0) return "сегодня";
  if (dayDiff === 1) return "вчера";
  if (dayDiff < 7) return `${dayDiff} ${plural(dayDiff, "день", "дня", "дней")} назад`;
  return new Intl.DateTimeFormat("ru-RU", {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(date);
}

/** Whole days since a moment: "сегодня", "1 день", "20 дней"; "—" when missing. */
export function daysSince(iso: string | null): string {
  const date = parseDbDate(iso);
  if (!date) return "—";
  const days = Math.floor((Date.now() - date.getTime()) / 86_400_000);
  return days < 1 ? "сегодня" : `${days} ${plural(days, "день", "дня", "дней")}`;
}

const ONE_DECIMAL = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });

/** "850", "45 тыс.", "1,2 млн". */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)} тыс.`;
  return `${ONE_DECIMAL.format(tokens / 1_000_000)} млн`;
}

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  return seconds < 60 ? `${seconds} с` : `${Math.floor(seconds / 60)} мин ${seconds % 60} с`;
}

const DIAGNOSTIC_REASON_LABEL: Record<string, string> = {
  completed: "Проверка завершена", token_limit: "Исчерпан бюджет токенов",
  tool_limit: "Исчерпан лимит инструментов", output_limit: "Исчерпан лимит материалов",
  deadline: "Истекло время проверки", timeout: "Истекло время проверки",
  provider_timeout: "Провайдер не ответил вовремя", provider_network: "Ошибка соединения с провайдером",
  provider_http: "Провайдер вернул ошибку", provider_error: "Ошибка провайдера",
  invalid_format: "Ответ не соответствует формату", parse_error: "Ответ не удалось разобрать",
  research_incomplete: "Остались непроверенные вопросы обзора",
  no_progress: "Повторные действия не продвинули проверку", incomplete_snapshot: "Копия репозитория неполная",
  incomplete_research: "Остались существенные вопросы", incomplete: "Проверка не завершена",
  cancelled: "Проверка отменена", superseded: "Проверка заменена новой",
  process_failure: "Процесс проверки завершился со сбоем", interrupted: "Проверка была прервана",
  verification_failed: "Перепроверка находок не завершена", publication_failed: "Не удалось опубликовать результат",
  format_error: "Ответ не соответствует формату", stall: "Повторные действия не продвинули проверку",
    context_limit: "Материалы не помещаются в окно модели", limited: "Разбор завершён с ограничениями",
    configuration_error: "Необходимо исправить настройки сервиса", model_configuration: "Необходимо проверить настройки модели",
    base_changed: "Базовая ветка изменилась — проверим актуальную версию", daily_tokens: "Ожидает дневного бюджета",
    daily_capacity: "Дневной бюджет меньше одного необходимого запроса",
};

export function diagnosticReasonLabel(reason: string): string {
  return DIAGNOSTIC_REASON_LABEL[reason] ?? "Иная причина завершения";
}

export function diagnosticPhaseLabel(phase: string): string {
  return ({ research: "Исследование", compact: "Сжатие памяти", compaction: "Сжатие памяти",
    synthesis: "Итоговый ответ", json_repair: "Исправление формата", repair: "Исправление формата",
    verify: "Перепроверка", verification: "Перепроверка" } as Record<string, string>)[phase] ?? "Запрос модели";
}

export function deliveryLabel(state: string): string {
  return ({ none: "Не опубликован", not_applicable: "Не требуется", pending: "Ожидает публикации", delivered: "Опубликован",
    published: "Опубликован", failed: "Ошибка публикации", superseded: "Заменён новой версией" } as Record<string, string>)[state] ?? "Состояние публикации неизвестно";
}

export function fullDate(iso: string | null): string {
  const date = parseDbDate(iso);
  if (!date) return "—";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

const FINDING_STATUS_LABEL: Record<FindingStatus, string> = {
  open: "Открыта",
  reopened: "Открыта повторно",
  pending: "Исправлено, ждёт слияния",
  closed: "Закрыта",
  dismissed: "Снята",
};

export function findingStatusLabel(status: FindingStatus): string {
  return FINDING_STATUS_LABEL[status] ?? status;
}

export function isOpenStatus(status: FindingStatus): boolean {
  return status === "open" || status === "reopened" || status === "pending";
}

const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "критично",
  important: "важно",
  info: "к сведению",
};

export function severityLabel(severity: Severity | null): string {
  return severity ? SEVERITY_LABEL[severity] : "—";
}

/** Higher = more serious. Used to sort findings by severity. */
export function severityRank(severity: Severity | null): number {
  return severity ? SEVERITIES.length - SEVERITIES.indexOf(severity) : 0;
}

const AREA_LABEL: Record<FindingArea, string> = {
  code: "Код",
  data: "Данные",
  methodology: "Методология",
  reproducibility: "Воспроизводимость",
  problem: "Постановка задачи",
  reasoning: "Научная логика",
  novelty: "Новизна и контекст",
  plan: "Расхождение с планом",
};

export function areaLabel(area: FindingArea | null): string {
  return area ? AREA_LABEL[area] : "Без области";
}

/** "src/a.py:42-58" for a file, "RESEARCH.md — раздел «Метрики»" otherwise. */
export function locationText(location: FindingLocation): string {
  if (!location.detail) return location.target;
  return location.kind === "file"
    ? `${location.target}:${location.detail}`
    : `${location.target} — ${location.detail}`;
}

/**
 * Human label for an analysis outcome. A failed commit analysis leaves the
 * check-run at action_required; a failed comment reconciliation blocks nothing.
 */
export function outcomeLabel(outcome: string | null, trigger: string | null): string {
  switch (outcome) {
    case null:
      return "разборов не было";
    case "ok":
      return "выполнен";
    case "partial":
      return trigger === "project_audit" ? "поиск не завершён" : "частичный обзор";
    case "parse_error":
      return "ответ модели не разобран";
    case "stale":
      return "устарел — пришёл новый коммит";
    case "error":
      return trigger === "project_audit" ? "поиск не завершён" : trigger === "comment" ? "сбой сверки по ответу студента" : "ошибка разбора";
    default:
      return outcome;
  }
}

const PR_STATE_LABEL: Record<string, string> = {
  open: "открыт",
  merged: "слит",
  closed: "закрыт без слияния",
};

export function prStateLabel(state: string | null): string {
  if (!state) return "—";
  return PR_STATE_LABEL[state] ?? state;
}

const TRIGGER_LABEL: Record<string, string> = {
  project_audit: "поиск проблем проекта",
  commit: "новый коммит",
  comment: "ответ студента",
  overview: "полный обзор",
};

/** A pull request by number; 0 is the service one holding project overviews. */
export function prLabel(number: number): string {
  return number === 0 ? "обзор проекта" : `PR #${number}`;
}

export function triggerLabel(trigger: string): string {
  return TRIGGER_LABEL[trigger] ?? trigger;
}

const WORK_KIND_LABEL: Record<string, string> = {
  project_audit: "Поиск проблем проекта",
  commit: "Разбор PR",
  comment: "Сверка по ответу студента",
  overview: "Полный обзор",
};

/** A kind of model work on the usage page, by the analysis trigger. */
export function workKindLabel(kind: string): string {
  return WORK_KIND_LABEL[kind] ?? kind;
}

const ROLE_LABEL: Record<Role, string> = {
  head: "руководитель центра",
  supervisor: "руководитель проекта",
};

export function roleLabel(role: Role): string {
  return ROLE_LABEL[role];
}

/** Russian plural for "замечание" (1 замечание / 2 замечания / 5 замечаний). */
export function findingsWord(n: number): string {
  return plural(n, "замечание", "замечания", "замечаний");
}

/** Russian plural for "проект". */
export function projectsWord(n: number): string {
  return plural(n, "проект", "проекта", "проектов");
}
