import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getViewer, listUsers } from "@/lib/users";
import {
  getLatestOverviewJob,
  getOverviewIssue,
  getProject,
  getProjectLastActivity,
  getProjectNotes,
  hasActiveProjectAnalysis,
  pendingOverviewRequests,
  getProjectParticipants,
  isSupervisorOf,
  listProjectAnalyses,
  listProjectFindings,
  listProjectSupervisors,
  listUnreviewedPrs,
  type AnalysisRow,
  type FindingRow,
  type JobStatus,
  type ProjectNotes as Notes,
} from "@/lib/curator/store";
import {
  areaLabel,
  findingStatusLabel,
  fullDate,
  isOpenStatus,
  outcomeLabel,
  prLabel,
  relativeDate,
  severityRank,
  triggerLabel,
} from "@/lib/format";
import { AppHeader, PageShell } from "@/components/AppHeader";
import { Breadcrumbs } from "@/components/Breadcrumbs";
import { Badge, SeverityBadge } from "@/components/ui/Badge";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/Card";
import { CollapsibleCard } from "@/components/ui/Collapsible";
import { RestartReviewButton } from "@/components/RestartReviewButton";
import { ProjectNotes, StartOverviewButton, StartProjectAuditButton } from "@/components/ProjectNotes";
import { Spinner } from "@/components/ui/Spinner";
import { latestProjectMap, latestProjectAudit, projectAuditEnabled } from "@/lib/curator/project-audit-store";
import { getMemorySha } from "@/lib/curator/store";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

export default async function ProjectPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const viewer = await getViewer();
  if (!viewer) redirect("/login");

  const projectId = Number((await params).id);
  const project = getProject(projectId);
  if (!project || Number.isNaN(projectId)) notFound();
  if (viewer.role === "supervisor" && !isSupervisorOf(viewer.userId, projectId)) {
    notFound();
  }
  const isHead = viewer.role === "head";

  const participants = getProjectParticipants(projectId);
  const findings = listProjectFindings(projectId);
  const analyses = listProjectAnalyses(projectId);
  const unreviewed = listUnreviewedPrs(projectId);
  const lastActivity = getProjectLastActivity(projectId);
  const notes = getProjectNotes(projectId);
  const overviewRequests = pendingOverviewRequests(projectId);
  const overviewJob = getLatestOverviewJob(projectId);
  const lastOverview = analyses.find((a) => a.trigger === "overview") ?? null;
  const overviewIssue = getOverviewIssue(projectId);
  const audit = latestProjectAudit(projectId);
  const projectAnalysisActive = hasActiveProjectAnalysis(projectId);
  const projectMap = latestProjectMap(projectId);
  const mapCurrent = projectMap !== null && projectMap.sha === getMemorySha(projectId);
  const auditAnalysis = audit?.analysisId ? analyses.find(a => a.id === audit.analysisId) : null;
  const supervisors = isHead
    ? (() => {
        const ids = new Set(listProjectSupervisors(projectId));
        return listUsers().filter((u) => ids.has(u.id)).map((u) => u.name ?? u.login);
      })()
    : [];

  // "Open" means open for the project: branch findings of PRs closed without merge never
  // reached the main branch and are listed apart (see принятые решения.md).
  const inClosedBranch = (f: FindingRow) => f.scope === "branch" && f.prState === "closed";
  const open = findings
    .filter((f) => isOpenStatus(f.status) && !inClosedBranch(f))
    .sort(compareOpen);
  const openInClosedPr = findings.filter((f) => isOpenStatus(f.status) && inClosedBranch(f));
  const dismissed = findings.filter((f) => f.status === "dismissed");
  const closed = findings.filter((f) => f.status === "closed");

  const title = project.name ?? project.repo;

  return (
    <>
      <AppHeader viewer={viewer} />
      <PageShell>
        <Breadcrumbs items={[{ label: "Проекты", href: "/" }, { label: title }]} />
        <div className="mt-2 mb-6">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
            <Link href={`/admin/projects/${projectId}`} className="text-sm text-muted-foreground hover:underline">Настройки проекта</Link>
            {project.status === "paused" && <Badge tone="neutral">на паузе</Badge>}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
            <a
              href={`https://github.com/${project.owner}/${project.repo}`}
              target="_blank"
              rel="noreferrer"
              className="hover:text-foreground hover:underline"
            >
              {project.owner}/{project.repo}
            </a>
            <span>Участники: {participants.length > 0 ? participants.join(", ") : "—"}</span>
            {isHead && (
              <span>
                Руководитель:{" "}
                {supervisors.length > 0 ? supervisors.join(", ") : <span className="text-amber">не назначен</span>}
              </span>
            )}
            <span>Последняя активность: {relativeDate(lastActivity)}</span>
          </div>
        </div>

        <div className="flex flex-col gap-5">
          {unreviewed.length > 0 && (
            <Card className="shadow-card">
              <CardHeader className="flex items-center justify-between">
                <CardTitle>Не разобраны</CardTitle>
                <span className="text-xs text-muted-foreground">{unreviewed.length}</span>
              </CardHeader>
              <CardBody className="pt-0">
                <ul className="flex flex-col divide-y divide-border text-sm">
                  {unreviewed.map((u) => (
                    <li key={u.prId} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                      <span>
                        <span className="font-medium">PR #{u.number}</span>
                        <span className="text-muted-foreground"> · {unreviewedReason(u.status, u.note, u.nextRunAt)}</span>
                      </span>
                      <RestartReviewButton prId={u.prId} disabled={u.status === "running" || (u.status === "queued" && u.note === "budget-wait")} />
                    </li>
                  ))}
                </ul>
              </CardBody>
            </Card>
          )}
          <Card className="shadow-card">
            <CardHeader className="flex items-center justify-between gap-3">
              <CardTitle>О проекте</CardTitle>
              <span className="text-xs text-muted-foreground">{notesSource(notes)}</span>
            </CardHeader>
            <CardBody className="flex flex-col gap-4 pt-0">
              <ProjectNotes projectId={projectId} notes={notes?.body || null} />
              {overviewRequests.map((r) => (
                <p key={r.prNumber} className="text-xs text-muted-foreground">
                  После слияния PR #{r.prNumber} куратор перечитает проект: {r.reason}
                </p>
              ))}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3 text-xs text-muted-foreground">
                <span role="status">
                  {overviewJob?.status === "running" && <Spinner />}
                  Полный обзор: {overviewState(overviewJob?.status ?? null, lastOverview)}
                  {overviewIssue !== null && (
                    <>
                      {" · "}
                      <a
                        href={`https://github.com/${project.owner}/${project.repo}/issues/${overviewIssue}`}
                        target="_blank"
                        rel="noreferrer"
                        className="hover:text-foreground hover:underline"
                      >
                        issue #{overviewIssue}
                      </a>
                    </>
                  )}
                </span>
                <StartOverviewButton projectId={projectId} disabled={projectAnalysisActive || overviewJob?.status === "queued"} />
              </div>
              {projectAuditEnabled() && (
                <div className="flex flex-col gap-3 border-t border-border pt-3 text-xs text-muted-foreground">
                  <p role="status">
                    {audit?.status === "running" && <Spinner />}
                    Поиск проблем: {audit ? audit.status === "running" ? "выполняется" : audit.status === "queued" ? "в очереди" : auditAnalysis?.summary ?? audit.lastError ?? "не завершён" : "ещё не запускался"}
                    {audit && <> · версия <code>{audit.sha.slice(0, 7)}</code></>}
                    {audit?.analysisId && <> · <Link className="hover:text-foreground hover:underline" href={`/projects/${projectId}/analyses/${audit.analysisId}`}>Результат</Link></>}
                  </p>
                  {audit?.status === "queued" && audit.lastError && <p role="status">{audit.lastError}</p>}
                  {!mapCurrent && <p>Сначала обновите карту: запустите полный обзор проекта.</p>}
                  <StartProjectAuditButton projectId={projectId} disabled={!mapCurrent || project.status !== "active" || projectAnalysisActive || audit?.status === "queued"} />
                </div>
              )}
            </CardBody>
          </Card>

          <Card className="shadow-card">
            <CardHeader className="flex items-center justify-between">
              <CardTitle>Открытые замечания</CardTitle>
              <span className="text-xs text-muted-foreground">{open.length}</span>
            </CardHeader>
            <CardBody className="pt-0">
              {open.length === 0 ? (
                <p className="py-3 text-sm text-muted-foreground">Открытых замечаний нет.</p>
              ) : (
                <FindingList findings={open} projectId={projectId} />
              )}
            </CardBody>
          </Card>

          {dismissed.length + closed.length > 0 && (
            <CollapsibleCard title="Закрытые замечания" count={dismissed.length + closed.length}>
              <div className="flex flex-col gap-5">
                {dismissed.length > 0 && (
                  <FindingGroup title="Сняты" tone="amber">
                    <FindingList findings={dismissed} projectId={projectId} closed />
                  </FindingGroup>
                )}
                {closed.length > 0 && (
                  <FindingGroup title="Исправлены">
                    <FindingList findings={closed} projectId={projectId} closed />
                  </FindingGroup>
                )}
              </div>
            </CollapsibleCard>
          )}

          {openInClosedPr.length > 0 && (
            <CollapsibleCard title="В pull request'ах, закрытых без слияния" count={openInClosedPr.length}>
              <FindingList findings={openInClosedPr} projectId={projectId} />
            </CollapsibleCard>
          )}

          {analyses.length > 0 && (
            <CollapsibleCard title="История разборов" count={analyses.length}>
              <AnalysisList analyses={analyses} projectId={projectId} />
            </CollapsibleCard>
          )}
        </div>
      </PageShell>
    </>
  );
}

/** Who wrote the current notes and when. */
function notesSource(notes: Notes | null): string {
  if (!notes) return "";
  const who = notes.actor ?? (notes.prNumber === null ? "куратор" : notes.prNumber === 0 ? "полный обзор" : `разбор PR #${notes.prNumber}`);
  return `${who} · ${relativeDate(notes.createdAt)}`;
}

function overviewState(status: JobStatus | null, last: AnalysisRow | null): string {
  if (status === "queued") return "в очереди";
  if (status === "running") return "идёт";
  if (status === "failed") return "не удался";
  if (last?.outcome === "partial") return "частичный — подробности в истории";
  if (last && last.outcome !== "ok") return "не удался — подробности в истории";
  const done = last ? relativeDate(last.createdAt) : "не проводился";
  return done;
}

function unreviewedReason(status: string, note: string | null, nextRunAt: string): string {
  if (status === "queued" && note === "budget-wait") return `ожидает бюджета, следующая проверка: ${fullDate(nextRunAt)}`;
  if (note === "pipeline-blocked") return "ожидает изменения настройки сервиса";
  if (note === "limited") return "разбор с ограничениями";
  if (status === "failed") return "разбор не удался";
  if (status === "done") return "ответ модели не удалось разобрать";
  if (note === "limit") return "исчерпан дневной лимит, разбор в очереди";
  if (note === "budget") return "исчерпан дневной бюджет токенов, разбор в очереди";
  return "не успел вовремя, разбор в очереди";
}

/** Reopened first (the model re-flagged it), then by severity, then most recent. */
function compareOpen(a: FindingRow, b: FindingRow): number {
  const re = Number(b.status === "reopened") - Number(a.status === "reopened");
  if (re !== 0) return re;
  const sev = severityRank(b.severity) - severityRank(a.severity);
  if (sev !== 0) return sev;
  return b.updatedAt.localeCompare(a.updatedAt);
}

function FindingGroup({
  title,
  tone,
  children,
}: {
  title: string;
  tone?: "amber";
  children: React.ReactNode;
}) {
  return (
    <section>
      <h3 className={cn("mb-2 text-xs font-semibold", tone === "amber" ? "text-amber" : "text-muted-foreground")}>
        {title}
      </h3>
      {children}
    </section>
  );
}

function FindingList({
  findings,
  projectId,
  closed,
}: {
  findings: FindingRow[];
  projectId: number;
  closed?: boolean;
}) {
  return (
    <ul className="flex flex-col divide-y divide-border">
      {findings.map((f) => (
        <li key={f.id} className="py-3 first:pt-0 last:pb-0">
          <Link
            href={`/projects/${projectId}/findings/${f.id}`}
            className="group flex items-start justify-between gap-3"
          >
            <div className="min-w-0">
              <p className={cn("font-medium group-hover:underline", closed && "text-foreground/80")}>
                {f.title}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {areaLabel(f.area)}
                {" · "}
                {closed
                  ? relativeDate(f.updatedAt)
                  : `с ${relativeDate(f.status === "reopened" ? (f.reopenedAt ?? f.updatedAt) : f.createdAt)}`}
              </p>
              {closed && f.lastReason && <p className="mt-1 text-xs">{f.lastReason}</p>}
            </div>
            {!closed && (
              <div className="flex shrink-0 items-center gap-1.5">
                {f.scope === "branch" && f.prNumber !== null && (
                  <Badge tone="neutral">в ветке PR #{f.prNumber}</Badge>
                )}
                {f.status !== "open" && (
                  <Badge tone={f.status === "reopened" ? "red" : "amber"}>
                    {findingStatusLabel(f.status)}
                  </Badge>
                )}
                <SeverityBadge severity={f.severity} />
              </div>
            )}
          </Link>
        </li>
      ))}
    </ul>
  );
}

function AnalysisList({ analyses, projectId }: { analyses: AnalysisRow[]; projectId: number }) {
  return (
    <ul className="flex flex-col divide-y divide-border text-sm">
      {analyses.map((a) => (
        <li key={a.id} className="py-2.5 first:pt-0 last:pb-0">
          <Link
            href={`/projects/${projectId}/analyses/${a.id}`}
            className="group flex flex-wrap items-center gap-x-2 gap-y-0.5"
          >
            <span className="font-medium group-hover:underline">{relativeDate(a.createdAt)}</span>
            <span className="text-muted-foreground">
              {a.trigger === "overview" || a.trigger === "project_audit"
                ? triggerLabel(a.trigger)
                : `${a.prNumber !== null ? prLabel(a.prNumber) : "—"} · ${triggerLabel(a.trigger)}`}
            </span>
            {a.outcome !== "ok" && (
              <Badge tone={a.outcome === "error" ? "red" : "amber"}>{outcomeLabel(a.outcome, a.trigger)}</Badge>
            )}
          </Link>
          {a.summary && <p className="mt-0.5 text-xs text-muted-foreground">{a.summary}</p>}
        </li>
      ))}
    </ul>
  );
}
