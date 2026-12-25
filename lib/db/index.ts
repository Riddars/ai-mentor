import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { databasePath } from "@/lib/config";
import type { FindingLocation } from "@/lib/curator/finding";
import { findingScope, type ChangedLines } from "@/lib/curator/scope";

// Единственная точка доступа к SQLite. node:sqlite — встроенный драйвер (Node 22+,
// помечен experimental). Весь остальной код ходит в БД только через getDb() и
// репозиторий lib/curator/store.ts: если драйвер понадобится заменить, правка —
// здесь и только здесь. См. docs/документация/принятые решения.md.

// Схема данных этапа 3 (память проекта). DDL идемпотентный: выполняется при каждом
// открытии, CREATE ... IF NOT EXISTS ничего не ломает на уже созданной базе.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id         INTEGER PRIMARY KEY,
  owner      TEXT NOT NULL,
  repo       TEXT NOT NULL,
  name       TEXT,
  status     TEXT NOT NULL DEFAULT 'active',
  github_repo_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (owner, repo)
);

CREATE TABLE IF NOT EXISTS participants (
  id            INTEGER PRIMARY KEY,
  project_id    INTEGER NOT NULL REFERENCES projects(id),
  github_login  TEXT NOT NULL,
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (project_id, github_login)
);

CREATE TABLE IF NOT EXISTS pull_requests (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES projects(id),
  number      INTEGER NOT NULL,
  author_login TEXT,
  title       TEXT,
  state       TEXT,
  head_sha    TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (project_id, number)
);

CREATE TABLE IF NOT EXISTS analyses (
  id               INTEGER PRIMARY KEY,
  pull_request_id  INTEGER NOT NULL REFERENCES pull_requests(id),
  head_sha         TEXT NOT NULL,
  trigger          TEXT NOT NULL,
  outcome          TEXT NOT NULL,
  summary          TEXT,
  provider         TEXT,
  model            TEXT,
  comment          TEXT,
  materials        TEXT,
  raw_response     TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS findings (
  id                INTEGER PRIMARY KEY,
  pull_request_id   INTEGER NOT NULL REFERENCES pull_requests(id),
  area              TEXT,
  severity          TEXT,
  title             TEXT NOT NULL,
  description       TEXT,
  locations         TEXT,
  verify            TEXT,
  evidence          TEXT,
  impact            TEXT,
  recommendation    TEXT,
  status            TEXT NOT NULL DEFAULT 'open',
  resolved_by_pr_id INTEGER REFERENCES pull_requests(id),
  first_analysis_id INTEGER REFERENCES analyses(id),
  last_analysis_id  INTEGER REFERENCES analyses(id),
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS finding_status_history (
  id          INTEGER PRIMARY KEY,
  finding_id  INTEGER NOT NULL REFERENCES findings(id),
  old_status  TEXT,
  new_status  TEXT NOT NULL,
  reason      TEXT,
  analysis_id INTEGER REFERENCES analyses(id),
  actor       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS student_responses (
  id              INTEGER PRIMARY KEY,
  pull_request_id INTEGER NOT NULL REFERENCES pull_requests(id),
  finding_id      INTEGER REFERENCES findings(id),
  github_login    TEXT,
  comment_id      INTEGER NOT NULL,
  body            TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (comment_id)
);

CREATE TABLE IF NOT EXISTS pending_review_commands (
  comment_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL,
  installation_id INTEGER NOT NULL,
  login TEXT NOT NULL,
  association TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  retry_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS github_events (
  id          INTEGER PRIMARY KEY,
  delivery_id TEXT NOT NULL,
  event_type  TEXT,
  action      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (delivery_id)
);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  login         TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL,
  name          TEXT,
  disabled      INTEGER NOT NULL DEFAULT 0,
  session_version INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (login)
);

CREATE TABLE IF NOT EXISTS project_supervisors (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  PRIMARY KEY (project_id, user_id)
);

-- Queue of reviews. A commit job carries the id of its required check-run; the check is
-- concluded when the review is done, or earlier with a "not reviewed" note (deadline or
-- daily limit) while the job keeps retrying.
CREATE TABLE IF NOT EXISTS review_jobs (
  id              INTEGER PRIMARY KEY,
  pull_request_id INTEGER NOT NULL REFERENCES pull_requests(id),
  kind            TEXT NOT NULL,
  head_sha        TEXT,
  check_run_id    INTEGER,
  payload         TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued',
  attempts        INTEGER NOT NULL DEFAULT 0,
  run_after       TEXT NOT NULL DEFAULT (datetime('now')),
  deadline_at     TEXT,
  check_concluded INTEGER NOT NULL DEFAULT 0,
  published_analysis_id INTEGER REFERENCES analyses(id),
  note            TEXT,
  last_error      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS review_jobs_status ON review_jobs (status, run_after);
CREATE TABLE IF NOT EXISTS review_notifications (
  id              INTEGER PRIMARY KEY,
  pull_request_id INTEGER NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  effect_key      TEXT NOT NULL,
  payload         TEXT NOT NULL,
  run_after       INTEGER NOT NULL DEFAULT (unixepoch()),
  lease_until     INTEGER NOT NULL DEFAULT 0,
  attempts        INTEGER NOT NULL DEFAULT 0,
  sent_at         INTEGER,
  UNIQUE(pull_request_id, effect_key)
);
CREATE INDEX IF NOT EXISTS review_notifications_due
  ON review_notifications(run_after, id) WHERE sent_at IS NULL;
`;

let cached: DatabaseSync | null = null;

/** Соединение-синглтон. Живёт всё время процесса (долгоживущий next start). */
export function getDb(): DatabaseSync {
  if (cached) {
    return cached;
  }
  // turbopackIgnore: путь к БД — настраиваемый (DATABASE_PATH), а не ассет проекта;
  // без этого сборка трассирует весь проект в вывод сервера.
  const path = resolve(/* turbopackIgnore: true */ process.cwd(), databasePath());
  mkdirSync(dirname(path), { recursive: true });

  const db = new DatabaseSync(path);
  // WAL: состояние проекта пишут несколько путей по разным расписаниям (вебхук,
  // будущие обзор и сбор статистики) — WAL не даёт читателю блокировать писателя,
  // busy_timeout переживает короткие пересечения писателей. См. принятые решения.md.
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  migrate(db);

  cached = db;
  return cached;
}

/**
 * Daily copy of the database next to it (`backups/curator-YYYY-MM-DD.db`), keeping the
 * `keep` most recent. A no-op when today's copy already exists.
 */
export function backupDatabase(keep = 7): void {
  const dir = resolve(process.cwd(), dirname(databasePath()), "backups");
  mkdirSync(dir, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const target = join(dir, `curator-${today}.db`);
  if (existsSync(target)) return;
  getDb().exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  const copies = readdirSync(dir)
    .filter((f) => /^curator-\d{4}-\d{2}-\d{2}\.db$/.test(f))
    .sort();
  for (const old of copies.slice(0, Math.max(0, copies.length - keep))) {
    rmSync(join(dir, old));
  }
}

/** Column-level migrations that CREATE TABLE IF NOT EXISTS cannot express. */
function migrate(db: DatabaseSync): void {
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  if (version < 3) {
    const columns = (
      db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    // Project lifecycle: active | paused | archived, replacing the earlier connected flag.
    if (!columns.includes("status")) {
      db.exec("ALTER TABLE projects ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    }
    if (columns.includes("connected")) {
      db.exec("ALTER TABLE projects DROP COLUMN connected");
    }
    db.exec("PRAGMA user_version = 3");
  }
  if (version < 4) {
    // Project lifecycle narrowed to active | paused; "archived" is folded into
    // paused (deliberate: archived projects become "on pause"). Deletion is now
    // a real delete (see панель руководителя.md).
    db.exec("UPDATE projects SET status = 'paused' WHERE status = 'archived'");
    db.exec("PRAGMA user_version = 4");
  }
  if (version < 5) {
    // Session revocation: the auth token carries the user's session_version and is
    // rejected once it changes (password change, account disabled).
    const columns = (
      db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!columns.includes("session_version")) {
      db.exec("ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0");
    }
    db.exec("PRAGMA user_version = 5");
  }
  if (version < 6) {
    // Universal finding shape: a fixed area instead of free-text category, a list of
    // locations instead of a single file:lines, three severity levels. Analyses keep
    // the published comment and the materials the model was given.
    const findingColumns = (
      db.prepare("PRAGMA table_info(findings)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    for (const column of ["area", "description", "locations"]) {
      if (!findingColumns.includes(column)) {
        db.exec(`ALTER TABLE findings ADD COLUMN ${column} TEXT`);
      }
    }
    if (findingColumns.includes("file")) {
      db.exec(`UPDATE findings SET locations = json_array(json_object(
                 'kind', 'file', 'target', file, 'detail', lines))
               WHERE file IS NOT NULL AND locations IS NULL`);
      db.exec("ALTER TABLE findings DROP COLUMN file");
      db.exec("ALTER TABLE findings DROP COLUMN lines");
    }
    if (findingColumns.includes("category")) {
      db.exec("ALTER TABLE findings DROP COLUMN category");
    }
    db.exec(`UPDATE findings SET severity = CASE LOWER(severity)
               WHEN 'high' THEN 'critical'
               WHEN 'medium' THEN 'important'
               WHEN 'low' THEN 'info'
               ELSE severity END`);

    const analysisColumns = (
      db.prepare("PRAGMA table_info(analyses)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    for (const column of ["comment", "materials"]) {
      if (!analysisColumns.includes(column)) {
        db.exec(`ALTER TABLE analyses ADD COLUMN ${column} TEXT`);
      }
    }
    db.exec("PRAGMA user_version = 6");
  }
  if (version < 7) {
    // Stable GitHub repository id (renames keep the link), head of each PR, the PR whose
    // merge finalises a fix, who made a status change (null = the model), and the raw
    // model answer of each analysis.
    addColumns(db, "projects", { github_repo_id: "INTEGER" });
    addColumns(db, "pull_requests", { head_sha: "TEXT" });
    addColumns(db, "findings", { resolved_by_pr_id: "INTEGER REFERENCES pull_requests(id)" });
    addColumns(db, "finding_status_history", { actor: "TEXT" });
    addColumns(db, "analyses", { raw_response: "TEXT" });
    db.exec("PRAGMA user_version = 7");
  }
  if (version < 8) {
    // How to check that a finding is fixed: set when the finding is created, like its title.
    addColumns(db, "findings", { verify: "TEXT" });
    db.exec("PRAGMA user_version = 8");
  }
  if (version < 9) {
    // How an analysis was made and what it cost; the scope of a finding (the main branch
    // or only its PR's branch) and the branch it was raised on; the branches of a PR.
    addColumns(db, "analyses", {
      mode: "TEXT",
      tokens_in: "INTEGER",
      tokens_out: "INTEGER",
      viewed_files: "TEXT",
    });
    addColumns(db, "findings", { scope: "TEXT NOT NULL DEFAULT 'project'", branch: "TEXT" });
    addColumns(db, "pull_requests", {
      base_ref: "TEXT",
      head_ref: "TEXT",
      merged_into_default: "INTEGER NOT NULL DEFAULT 0",
    });
    // The base branch was not stored before: merged PRs are taken as merged into the main one.
    db.exec("UPDATE pull_requests SET merged_into_default = 1 WHERE state = 'merged'");
    // Findings of unmerged PRs, by the files of the analysis that raised them (lines unknown).
    const rows = db
      .prepare(
        `SELECT f.id, f.locations, a.materials FROM findings f
         JOIN pull_requests pr ON pr.id = f.pull_request_id
         LEFT JOIN analyses a ON a.id = f.first_analysis_id
         WHERE COALESCE(pr.state, 'open') != 'merged'`,
      )
      .all() as Array<{ id: number; locations: string | null; materials: string | null }>;
    const setBranch = db.prepare("UPDATE findings SET scope = 'branch' WHERE id = @id");
    for (const row of rows) {
      const files = parseJsonOr<{ files?: string[] }>(row.materials, {}).files ?? [];
      const changed: ChangedLines = new Map(files.map((f) => [f, null]));
      const locations = parseJsonOr<FindingLocation[]>(row.locations, []);
      if (findingScope(locations, changed, false) === "branch") setBranch.run({ id: row.id });
    }
    db.exec("PRAGMA user_version = 9");
  }
  if (version < 10) {
    // Was: rubles per analysis and provider top-ups; both removed in version 13.
    db.exec("PRAGMA user_version = 10");
  }
  if (version < 11) {
    // Project memory beyond findings: notes about the project (every edit is a new version);
    // the main-branch commit the memory covers and the GitHub issue holding the overview; the
    // notes a PR review proposes (applied when the PR is merged) and the notes version it saw.
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_notes (
        id          INTEGER PRIMARY KEY,
        project_id  INTEGER NOT NULL REFERENCES projects(id),
        body        TEXT NOT NULL,
        analysis_id INTEGER REFERENCES analyses(id),
        actor       TEXT,
        created_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    addColumns(db, "projects", { memory_sha: "TEXT", overview_issue: "INTEGER" });
    addColumns(db, "analyses", { notes_proposal: "TEXT", notes_base: "INTEGER" });
    db.exec("PRAGMA user_version = 11");
  }
  if (version < 12) {
    // The agent's run step by step, shown on the analysis page.
    addColumns(db, "analyses", { agent_log: "TEXT" });
    db.exec("PRAGMA user_version = 12");
  }
  if (version < 13) {
    // Usage is shown in tokens only: rubles and provider top-ups are dropped.
    const columns = (db.prepare("PRAGMA table_info(analyses)").all() as Array<{ name: string }>).map((c) => c.name);
    if (columns.includes("cost_rub")) db.exec("ALTER TABLE analyses DROP COLUMN cost_rub");
    db.exec("DROP TABLE IF EXISTS balance_entries");
    db.exec("PRAGMA user_version = 13");
  }
  if (version < 14) {
    // A PR review no longer writes the notes: it may ask to re-read the project once merged.
    addColumns(db, "analyses", { overview_reason: "TEXT" });
    const columns = (db.prepare("PRAGMA table_info(analyses)").all() as Array<{ name: string }>).map((c) => c.name);
    for (const column of ["notes_proposal", "notes_base"]) {
      if (columns.includes(column)) db.exec(`ALTER TABLE analyses DROP COLUMN ${column}`);
    }
    db.exec("PRAGMA user_version = 14");
  }
  if (version < 15) {
    // Tie a published result to its queue job so an explicit Re-run of the same SHA runs again.
    addColumns(db, "review_jobs", { published_analysis_id: "INTEGER REFERENCES analyses(id)" });
    db.exec("PRAGMA user_version = 15");
  }
  if (version < 16) {
    addColumns(db, "projects", { merged_sync_at: "TEXT" });
    db.exec("PRAGMA user_version = 16");
  }
  if (version < 17) {
    addColumns(db, "pull_requests", { acknowledged: "INTEGER NOT NULL DEFAULT 0" });
    // Old public projects must not backfill every historical merge when recovery
    // starts covering both visibility modes. Private projects with a checkpoint keep it.
    db.exec("UPDATE projects SET merged_sync_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE merged_sync_at IS NULL");
    db.exec("PRAGMA user_version = 17");
  }
  if (version < 19) {
    // Version 18 existed in an unpublished local branch with different migrations
    // 16/17. Repair its missing columns as well as upgrading deployed version 17.
    addColumns(db, "projects", { merged_sync_at: "TEXT" });
    addColumns(db, "pull_requests", { acknowledged: "INTEGER NOT NULL DEFAULT 0" });
    addColumns(db, "review_jobs", { publication_key: "TEXT", publication_body: "TEXT" });
    db.exec("PRAGMA user_version = 19");
  }
  if (version < 20) {
    addColumns(db, "projects", {
      activity_at: "TEXT", activity_checked_at: "TEXT",
      activity_revision: "INTEGER NOT NULL DEFAULT 0", pause_reason: "TEXT", paused_at: "TEXT",
    });
    db.exec(`CREATE TABLE IF NOT EXISTS pause_notifications (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      pr_number INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
      retry_after TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY(project_id, pr_number)
    ); PRAGMA user_version = 20;`);
  }
  if (version < 21) {
    // Optional diagnostics preserve legacy outcomes and survive publication retries.
    addColumns(db, "analyses", { diagnostics_json: "TEXT" });
    addColumns(db, "review_jobs", { publication_attempts: "INTEGER NOT NULL DEFAULT 0" });
    db.exec(`CREATE TABLE IF NOT EXISTS review_diagnostic_events (
      id INTEGER PRIMARY KEY,
      job_id INTEGER NOT NULL REFERENCES review_jobs(id) ON DELETE CASCADE,
      event_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS review_diagnostic_events_job ON review_diagnostic_events(job_id, id);
    PRAGMA user_version = 21;`);
  }
  if (version < 22) {
    db.exec(`CREATE TABLE IF NOT EXISTS context_pipeline_parts (
      scope TEXT NOT NULL, part_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      response_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY(scope, part_id)
    ); PRAGMA user_version = 22;`);
  }
  if (version < 23) {
    addColumns(db, "context_pipeline_parts", { job_id: "INTEGER REFERENCES review_jobs(id) ON DELETE CASCADE" });
    db.exec("CREATE INDEX IF NOT EXISTS context_pipeline_parts_job ON context_pipeline_parts(job_id); PRAGMA user_version = 23;");
  }
  if (version < 24) {
    db.exec("SAVEPOINT audit_v24");
    try {
    db.exec(`CREATE TABLE IF NOT EXISTS project_maps (
      id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      job_id INTEGER NOT NULL UNIQUE REFERENCES review_jobs(id) ON DELETE CASCADE,
      analysis_id INTEGER NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
      sha TEXT NOT NULL, body TEXT NOT NULL, manifest TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS project_audit_runs (
      job_id INTEGER PRIMARY KEY REFERENCES review_jobs(id) ON DELETE CASCADE,
      map_id INTEGER NOT NULL REFERENCES project_maps(id) ON DELETE CASCADE,
      automatic INTEGER NOT NULL DEFAULT 0,
      input_json TEXT, analysis_id INTEGER REFERENCES analyses(id) ON DELETE SET NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS project_audit_automatic ON project_audit_runs(map_id) WHERE automatic=1;
    PRAGMA user_version = 24;`);
    db.exec("RELEASE audit_v24");
    } catch (error) {
      db.exec("ROLLBACK TO audit_v24; RELEASE audit_v24");
      throw error;
    }
  }
  if (version < 25) {
    db.exec(`CREATE TABLE IF NOT EXISTS project_findings_issues (
      project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      issue_number INTEGER NOT NULL,
      body_hash TEXT NOT NULL
    ); PRAGMA user_version = 25;`);
  }
  if (version < 26) {
    db.exec(`BEGIN;
      WITH latest AS (
        SELECT (SELECT MAX(a.id) FROM analyses a WHERE a.pull_request_id=pr.id
          AND a.trigger='commit' AND a.outcome IN ('ok', 'partial') AND a.head_sha=pr.head_sha) AS id
        FROM pull_requests pr WHERE pr.number>0 AND pr.state='open'
      ), requests AS (
        SELECT a.id, CASE WHEN json_valid(a.raw_response) THEN json_extract(a.raw_response,'$.refreshOverview') END AS reason
        FROM analyses a JOIN latest ON latest.id=a.id WHERE a.outcome='partial' AND a.overview_reason IS NULL
      )
      UPDATE analyses SET overview_reason=(SELECT reason FROM requests WHERE requests.id=analyses.id)
      WHERE id IN (SELECT id FROM requests WHERE typeof(reason)='text' AND length(trim(reason)) BETWEEN 1 AND 500);
      PRAGMA user_version = 26;
      COMMIT;`);
  }
  if (version < 27) {
    db.exec("SAVEPOINT reply_backfill_v27");
    try {
      addColumns(db, "projects", { reply_sync_from: "TEXT", reply_sync_at: "TEXT" });
      db.exec(`UPDATE projects
        SET reply_sync_from = COALESCE(reply_sync_from, strftime('%Y-%m-%dT%H:%M:%SZ', MAX(datetime(created_at), datetime('now', '-10 minutes')))),
            reply_sync_at = COALESCE(reply_sync_at, strftime('%Y-%m-%dT%H:%M:%SZ', MAX(datetime(created_at), datetime('now', '-10 minutes')), '-1 second'));
        PRAGMA user_version=27; RELEASE reply_backfill_v27;`);
    } catch (error) {
      db.exec("ROLLBACK TO reply_backfill_v27; RELEASE reply_backfill_v27");
      throw error;
    }
  }

}

function parseJsonOr<T>(raw: string | null, fallback: T): T {
  try {
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function addColumns(db: DatabaseSync, table: string, columns: Record<string, string>): void {
  const existing = (
    db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  ).map((c) => c.name);
  for (const [name, type] of Object.entries(columns)) {
    if (!existing.includes(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
}
