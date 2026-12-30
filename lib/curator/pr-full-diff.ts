import { spawn } from "node:child_process";
import { mkdtemp, rm, opendir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { getInstallationToken } from "@/lib/github/auth";
import { githubRequest } from "@/lib/github/api";
import type { ReviewParams } from "./review";
import { hashText, sourceUnit, splitTextUnit, type ContextSource, type SourceUnit } from "./context-parts";
import { changedFileExclusion, reviewFileExclusion } from "./snapshot-policy";
import { notebookCells } from "./notebook";
import { ExecutionBudget, ExecutionBudgetError } from "@/lib/llm/execution";

export interface DiffChange { oldMode: string; newMode: string; oldBlob: string; newBlob: string; status: string; oldPath: string; newPath: string }
interface DiffLine { from: number; to: number; oldLine: number | null; newLine: number | null; operation: string }
export interface DiffSource extends ContextSource { change: DiffChange; lines: DiffLine[]; hunks: number[]; omittedReason?: string }
export interface FullFile { path: string; revision: string; blob: string; mode: string; bytes: Buffer }
export interface ReviewSnapshot {
  base: string; head: string; mergeBase: string;
}
export interface ReviewRepository extends ReviewSnapshot {
  changes: DiffChange[]; sources: DiffSource[];
  headPaths?(): Promise<ReadonlySet<string>>;
  readFile(path: string, revision: "head" | "base"): Promise<FullFile | null>;
}
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_REPOSITORY_BYTES = 512 * 1024 * 1024;
const MAX_PATCH_ARGUMENT_CHARS = 10000;
type SnapshotStage = "merge-base" | "raw-changes" | "text-patch" | "notebook" | "prepare" | "fetch";

async function snapshotStep<T>(snapshotStage: SnapshotStage, run: () => T | Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const snapshotDetail = error instanceof ExecutionBudgetError ? error.reason
      : /output exceeds/.test(message) ? "output-limit"
      : /disk loading limit/.test(message) ? "disk-limit"
      : /coverage mismatch|patch block/.test(message) ? "coverage-mismatch"
      : /merge base/.test(message) ? "missing-merge-base"
      : /disk symlink/.test(message) ? "unexpected-disk-link"
      : /invalid raw|rename target/.test(message) ? "invalid-raw-changes"
      : error instanceof TypeError && /utf-8|encoded data/i.test(message) ? "invalid-encoding"
      : "command-failed";
    // Keep cancellation/deadline semantics; persist only these controlled stage/detail values.
    if (error instanceof ExecutionBudgetError) throw Object.assign(error, { snapshotStage, snapshotDetail });
    // Transport exit may be a temporary connection failure; worker retries it within its normal retry window.
    if (snapshotStage === "fetch" && /^git_failed: fetch /.test(message)) {
      throw Object.assign(new Error("snapshot_fetch_failed"), { reason: "snapshot_fetch_failed", snapshotStage, snapshotDetail });
    }
    throw Object.assign(new Error("incomplete_snapshot: " + snapshotStage + "/" + snapshotDetail), { snapshotStage, snapshotDetail });
  }
}
async function checkGitDisk(directory: string, maximum: number) {
  let total = 0;
  const pending = [directory];
  while (pending.length) {
    let entries;
    try { entries = await opendir(pending.pop()!); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    for await (const entry of entries) {
      const path = join(entries.path, entry.name);
      if (entry.isSymbolicLink()) throw new Error("incomplete_snapshot: unexpected Git disk symlink");
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) {
        try { total += (await stat(path)).size; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (total > maximum) throw new Error("incomplete_snapshot: Git disk loading limit exceeded");
      }
    }
  }
}

export async function safeGit(directory: string, args: string[], options: { env?: Record<string, string | undefined>; timeoutMs?: number; maxBytes?: number; input?: string | Buffer;
  maxRepositoryBytes?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
  if (options.signal?.aborted) throw new ExecutionBudgetError("cancelled");
  const diskLimit = options.maxRepositoryBytes ?? MAX_REPOSITORY_BYTES;
  await checkGitDisk(directory, diskLimit);
  return new Promise((resolve, reject) => {
    const inherited = { ...process.env };
    for (const key of Object.keys(inherited)) if (key.toUpperCase().startsWith("GIT_")) delete inherited[key];
    const child = spawn("git", ["-c", "core.hooksPath=", "-c", "core.attributesFile=", "-c", "core.quotePath=true",
      "-c", "diff.external=", "-c", "credential.helper=", "-c", "fetch.unpackLimit=1", "--git-dir=" + directory, ...args], {
      windowsHide: true, detached: process.platform !== "win32", shell: false, env: { ...inherited,
        GIT_CONFIG_COUNT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        GIT_TERMINAL_PROMPT: "0", ...options.env, NODE_ENV: process.env.NODE_ENV ?? "development" },
    });
    const chunks: Buffer[] = [];
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
    let bytes = 0, failure: Error | undefined;
    let stopped = false, closed = false;
    const stop = (error: Error) => {
      if (closed) return;
      failure ??= error;
      if (stopped || !child.pid) return;
      stopped = true;
      if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.on("error", () => child.kill());
      } else { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
    };
    const abort = () => stop(new ExecutionBudgetError(options.signal?.reason?.name === "TimeoutError" ? "deadline" : "cancelled"));
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const timer = setTimeout(() => stop(new ExecutionBudgetError("deadline")), Math.max(1, options.timeoutMs ?? 120000));
    let checking = false;
    const watchdog = setInterval(() => {
      if (checking || stopped) return;
      checking = true;
      void checkGitDisk(directory, diskLimit).catch(stop).finally(() => { checking = false; });
    }, 250);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > (options.maxBytes ?? MAX_BYTES)) stop(new Error("incomplete_snapshot: git output exceeds safe loading limit"));
      else chunks.push(chunk);
    });
    // Do not echo stderr: transport errors may contain authorization details.
    child.stderr.resume();
    child.on("error", error => { failure = error; });
    child.on("close", code => {
      closed = true;
      clearTimeout(timer); clearInterval(watchdog); options.signal?.removeEventListener("abort", abort);
      if (failure || code !== 0) reject(failure ?? new Error(`git_failed: ${args[0]} (exit ${code})`));
      else void checkGitDisk(directory, diskLimit).then(() => resolve(Buffer.concat(chunks)), reject);
    });
  });
}
export function parseRawChanges(raw: Buffer): DiffChange[] {
  const tokens = new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\0");
  const result: DiffChange[] = [];
  for (let i = 0; i < tokens.length && tokens[i];) {
    const header = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z]\d*)$/.exec(tokens[i++]);
    if (!header || !tokens[i]) throw new Error("incomplete_snapshot: invalid raw git diff");
    const oldPath = tokens[i++];
    const status = header[5];
    const newPath = /^[RC]/.test(status) ? tokens[i++] : oldPath;
    if (!newPath) throw new Error("incomplete_snapshot: missing rename target");
    result.push({ oldMode: header[1], newMode: header[2], oldBlob: header[3], newBlob: header[4], status, oldPath, newPath });
  }
  return result;
}
function diffLines(text: string): { lines: DiffLine[]; hunks: number[] } {
  const lines: DiffLine[] = [], hunks: number[] = [];
  let offset = 0, old = 0, current = 0, inside = false;
  for (const raw of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (raw.startsWith("diff --git ")) inside = false;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) { old = Number(hunk[1]); current = Number(hunk[2]); inside = true; hunks.push(offset); }
    const operation = inside && !hunk ? raw[0] : "metadata";
    const oldLine = inside && ["-", " "].includes(operation) ? old++ : null;
    const newLine = inside && ["+", " "].includes(operation) ? current++ : null;
    const end = offset + Buffer.byteLength(raw);
    lines.push({ from: offset, to: end, oldLine, newLine, operation }); offset = end;
  }
  return { lines, hunks };
}
function notebookChange(change: DiffChange) {
  return /\.ipynb$/i.test(change.oldPath) || /\.ipynb$/i.test(change.newPath);
}

function makeDiffSource(change: DiffChange, revision: string, original?: Buffer, notebookView?: string): DiffSource {
  const omittedReason = changedFileExclusion(change.oldPath, change.newPath) ?? undefined;
  const notebook = notebookChange(change);
  const patch = omittedReason ? JSON.stringify({ change, omittedReason })
    : notebook ? notebookView ?? JSON.stringify({ change, cells: "unavailable" })
    : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original);
  const bytes = Buffer.from(patch);
  const viewHash = hashText(bytes);
  const id = hashText(JSON.stringify([revision, change, viewHash]));
  // For metadata-only views, the two immutable Git object IDs identify the original.
  return { id, path: change.newPath, revision, kind: "diff", bytes: bytes.length,
    originalHash: hashText(original ?? JSON.stringify(change)), viewHash,
    transformation: omittedReason ? "excluded-diff-metadata-v2" : notebook ? "notebook-code-markdown-v1" : "git-unified-diff-v1",
    change, omittedReason, ...diffLines(patch), read: async (from: number, to: number) => bytes.subarray(from, to) };
}

export function diffSources(rawPatch: Buffer, changes: DiffChange[], revision: string, notebooks = new Map<DiffChange, string>()): DiffSource[] {
  // Latin-1 preserves byte offsets while locating Git's ASCII patch headers.
  const text = rawPatch.toString("latin1");
  const starts = [...text.matchAll(/^diff --git /gm)].map(match => match.index);
  if ((starts.length && starts[0] !== 0) || starts.length < changes.length) throw new Error("incomplete_snapshot: raw/patch file coverage mismatch");
  let block = 0;
  const result = changes.map(change => {
    const start = starts[block];
    if (start === undefined) throw new Error("incomplete_snapshot: missing patch block");
    let count = 1;
    const first = text.slice(start, starts[block + 1] ?? text.length);
    const second = text.slice(starts[block + 1] ?? text.length, starts[block + 2] ?? text.length);
    // Git emits a type change as a deletion and addition sharing one raw T record.
    if (change.status === "T" && /^deleted file mode /m.test(first) && /^new file mode /m.test(second) && first.split("\n")[0] === second.split("\n")[0]) count = 2;
    const original = rawPatch.subarray(start, starts[block + count] ?? rawPatch.length);
    block += count;
    return makeDiffSource(change, revision, original, notebooks.get(change));
  });
  if (block !== starts.length) throw new Error("incomplete_snapshot: unassigned patch blocks");
  return result;
}
/** A literal pathspec also matches its descendants after a file-to-directory change.
 * A glob with exactly one singleton character class matches only the named file. */
function exactPatchPath(path: string): string {
  // Every path admitted by snapshotExclusion has an ASCII allowlisted name or extension.
  let index = path.length - 1;
  while (index >= 0 && !/[A-Za-z0-9]/.test(path[index])) index--;
  if (index < 0) throw new Error("incomplete_snapshot: raw/patch file coverage mismatch");
  const escape = (part: string) => part.replace(/[\\*?[\]]/g, "\\$&");
  return ":(top,glob)" + escape(path.slice(0, index)) + "[" + path[index] + "]" + escape(path.slice(index + 1));
}

function* patchBatches(changes: DiffChange[]) {
  let batch: DiffChange[] = [], paths = new Set<string>(), chars = 0;
  for (const change of changes) {
    const pair = [...new Set([change.oldPath, change.newPath].map(exactPatchPath))];
    const count = (path: string) => (path.length + 3) * 2; // conservative Windows argv quoting bound
    const added = pair.reduce((n, path) => n + (paths.has(path) ? 0 : count(path)), 0);
    if (batch.length && chars + added > MAX_PATCH_ARGUMENT_CHARS) {
      yield { batch, paths: [...paths] };
      batch = []; paths = new Set(); chars = 0;
    }
    batch.push(change);
    for (const path of pair) if (!paths.has(path)) { paths.add(path); chars += count(path); }
  }
  if (batch.length) yield { batch, paths: [...paths] };
}

const changeKey = (change: DiffChange) => JSON.stringify(change);

export async function splitDiffUnit(unit: SourceUnit) {
  const source = unit.source as DiffSource;
  const hunks = source.hunks.filter(position => position > unit.from && position < unit.to);
  if (hunks.length) {
    const middle = (unit.from + unit.to) / 2;
    const cut = hunks.reduce((best, p) => Math.abs(p - middle) < Math.abs(best - middle) ? p : best);
    return [sourceUnit(source, unit.from, cut), sourceUnit(source, cut, unit.to)];
  }
  return splitTextUnit(unit);
}
export function diffRangeMetadata(unit: SourceUnit) {
  const source = unit.source as DiffSource;
  let low = 0, high = source.lines.length;
  while (low < high) { const middle = (low + high) >>> 1; if (source.lines[middle].to <= unit.from) low = middle + 1; else high = middle; }
  const line = source.lines[low];
  return { change: source.change, fromByte: unit.from, toByte: unit.to,
    firstLine: line ? { old: line.oldLine, new: line.newLine, operation: line.operation, byteOffsetWithinLine: unit.from - line.from } : null,
    fragment: unit.from !== 0 || unit.to !== source.bytes };
}
export async function openReviewRepository(directory: string, base: string, head: string, env?: Record<string, string | undefined>, pinnedMergeBase?: string, budget?: ExecutionBudget): Promise<ReviewRepository> {
  const git = (args: string[], options: { maxBytes?: number } = {}) => {
    if (budget && budget.remainingMs <= 0) throw new ExecutionBudgetError("deadline");
    return safeGit(directory, args, { ...options, env, timeoutMs: Math.min(120000, budget?.remainingMs ?? 120000),
      signal: budget ? AbortSignal.timeout(Math.max(1, budget.remainingMs)) : undefined });
  };
  if (!SHA.test(base) || !SHA.test(head)) throw new Error("Invalid revision");
  const mergeBase = await snapshotStep("merge-base", async () => {
    const revision = pinnedMergeBase ?? (await git(["merge-base", base, head])).toString("utf8").trim();
    if (!SHA.test(revision)) throw new Error("incomplete_snapshot: unavailable merge base");
    return revision;
  });
  const flags = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--no-abbrev"];
  const changes = await snapshotStep("raw-changes", async () =>
    parseRawChanges(await git(["diff", ...flags, "--raw", "-z", mergeBase, head, "--"])));
  const revision = `${mergeBase}..${head}`;
  // Keep the full immutable change inventory, but never generate text patches for excluded paths or notebooks.
  const patchable = changes.filter(change => !changedFileExclusion(change.oldPath, change.newPath) && !notebookChange(change));
  const patches = await snapshotStep("text-patch", async () => {
    const sources = new Map<DiffChange, DiffSource>();
    let remainingBytes = MAX_BYTES;
    for (const { batch, paths } of patchBatches(patchable)) {
      // Read the raw inventory of the *same invocation* as the patch. Fail closed if restricting
      // paths altered rename detection, rather than assigning a block to the wrong change.
      const combined = await git(["diff", ...flags, "--raw", "-z", "--patch", "--unified=3", mergeBase, head, "--", ...paths],
        { maxBytes: remainingBytes });
      remainingBytes -= combined.length;
      const separator = combined.indexOf(Buffer.from([0, 0]));
      if (separator < 0) throw new Error("incomplete_snapshot: raw/patch file coverage mismatch");
      const actual = parseRawChanges(combined.subarray(0, separator + 1));
      const expected = new Map(batch.map(change => [changeKey(change), change]));
      if (actual.length !== batch.length || actual.some(change => !expected.has(changeKey(change)))) {
        throw new Error("incomplete_snapshot: raw/patch file coverage mismatch");
      }
      const ordered = actual.map(change => expected.get(changeKey(change))!);
      for (const source of diffSources(combined.subarray(separator + 2), ordered, revision)) sources.set(source.change, source);
    }
    if (sources.size !== patchable.length) throw new Error("incomplete_snapshot: raw/patch file coverage mismatch");
    return sources;
  });
  const notebooks = new Map<DiffChange, string>();
  await snapshotStep("notebook", async () => {
    for (const change of changes) {
      if (!notebookChange(change) || changedFileExclusion(change.oldPath, change.newPath)) continue;
      const views = [];
      for (const [side, path, blob, mode] of [
        ["base", change.oldPath, change.oldBlob, change.oldMode],
        ["head", change.newPath, change.newBlob, change.newMode],
      ]) {
        if (!/\.ipynb$/i.test(path) || !/^100(?:644|755)$/.test(mode) || !SHA.test(blob)) continue;
        const size = Number((await git(["cat-file", "-s", blob])).toString("utf8"));
        if (size > 50 * 1024 * 1024) continue;
        const cells = notebookCells((await git(["cat-file", "blob", blob], { maxBytes: 50 * 1024 * 1024 })).toString("utf8"));
        if (cells !== null) views.push(`=== ${side}: ${path} ===\n${cells}`);
      }
      if (views.length) notebooks.set(change, views.join("\n\n"));
    }
  });
  const sources = changes.map(change => patches.get(change) ?? makeDiffSource(change, revision, undefined, notebooks.get(change)));
  return { base, head, mergeBase, changes, sources,
    async headPaths() {
      const bytes = await git(["ls-tree", "-r", "-t", "-z", "--name-only", head]);
      const paths = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (paths && !paths.endsWith("\0")) throw new Error("incomplete_snapshot: truncated Git tree");
      return new Set(paths.split("\0").filter(Boolean));
    },
    async readFile(path, revision) {
      if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0") || path.split("/").some(p => p === ".." || p === "." || !p)) return null;
      if (reviewFileExclusion(path, changes)) return null;
      const sha = revision === "base" ? mergeBase : head;
      const entry = async (name: string) => /^(\d{6}) (\w+) ([0-9a-f]+)\t/.exec(
        (await git(["ls-tree", "-z", sha, "--", ":(literal)" + name])).toString("utf8"));
      let match = await entry(path);
      if (match?.[1] === "120000" && match[2] === "blob") {
        // Resolve one committed link inside this Git tree, without touching the filesystem.
        const targetBytes = await git(["cat-file", "blob", match[3]], { maxBytes: 4096 });
        const target = targetBytes.toString("utf8");
        if (!target || !Buffer.from(target).equals(targetBytes) || target.startsWith("/") || /[\\:\x00-\x1f]/.test(target)) return null;
        const resolved = posix.join(posix.dirname(path), target);
        if (resolved === ".." || resolved.startsWith("../") || changedFileExclusion(path, resolved) ||
            reviewFileExclusion(resolved, changes)) return null;
        match = await entry(resolved);
      }
      if (!match || match[2] !== "blob") return null;
      const mode = match[1], blob = match[3];
      if (!/^100(?:644|755)$/.test(mode)) return null;
      const size = Number((await git(["cat-file", "-s", blob])).toString("utf8"));
      if (size > 50 * 1024 * 1024) throw new Error("file_too_large: safe blob loading limit");
      return { path, revision: sha, blob, mode, bytes: await git(["cat-file", "blob", blob], { maxBytes: 50 * 1024 * 1024 }) };
    } };
}
type SnapshotTarget = Pick<ReviewParams, "owner" | "repo" | "installationId" | "prNumber" | "headSha">;
type PrRevisions = { base: { sha?: string }; head: { sha?: string } };
type MergeMetadata = { merge_commit_sha?: string | null; commits?: number };
type GitCommand = (args: string[]) => Promise<Buffer>;

function snapshotRepoPath(params: SnapshotTarget) {
  if (!/^[A-Za-z0-9_.-]+$/.test(params.owner) || !/^[A-Za-z0-9_.-]+$/.test(params.repo) || !SHA.test(params.headSha)) throw new Error("Invalid repository target");
  return `/repos/${params.owner}/${params.repo}`;
}

async function loadPrSnapshot(params: SnapshotTarget, token: string, pr?: PrRevisions, signal?: AbortSignal): Promise<ReviewSnapshot> {
  const path = snapshotRepoPath(params);
  const source = pr ?? await githubRequest<PrRevisions>(`${path}/pulls/${params.prNumber}`, { token, signal });
  const base = source.base.sha, head = params.headSha;
  if (source.head.sha !== head || !base || !SHA.test(base)) throw new Error("superseded: PR revisions changed");
  // Only consume merge_base_commit from compare, never its capped files/patch list.
  const comparison = await githubRequest<{ merge_base_commit: { sha: string } }>(`${path}/compare/${base}...${head}?per_page=1`, { token, signal });
  const mergeBase = await snapshotStep("merge-base", () => {
    const revision = comparison.merge_base_commit?.sha;
    if (!revision || !SHA.test(revision)) throw new Error("incomplete_snapshot: unavailable merge base");
    return revision;
  });
  return { base, mergeBase, head };
}

export async function captureReviewSnapshot(params: SnapshotTarget, pr?: PrRevisions): Promise<ReviewSnapshot> {
  return loadPrSnapshot(params, await getInstallationToken(params.installationId), pr);
}

/** GitHub returns the landing tip for all three merge methods. Linear rebases can land several commits. */
export async function resolveLandingBase(head: string, sourceHead: string, commitCount: number | undefined, fetchParents: (sha: string) => Promise<string[]>,
  introducedByPr: (sha: string) => Promise<boolean>): Promise<string> {
  const parents = await fetchParents(head);
  if ((parents.length === 2 && parents[1] === sourceHead) || (parents.length === 1 && commitCount === 1)) return parents[0];
  if (parents.length !== 1 || !await introducedByPr(head)) throw new Error("merge base could not be established for the merged PR");
  let base = parents[0];
  for (let count = 1; await introducedByPr(base); count++) {
    // A rebase cannot introduce more commits than the source PR contains.
    if (count >= (commitCount ?? 100)) throw new Error("merge base exceeds the known merged PR length");
    const predecessor = await fetchParents(base);
    if (predecessor.length !== 1) throw new Error("merge base has an unexpected first-parent chain");
    base = predecessor[0];
  }
  return base;
}

async function loadMergedSnapshot(params: SnapshotTarget & { mergedCommitSha?: string }, token: string, pr?: MergeMetadata, signal?: AbortSignal): Promise<ReviewSnapshot> {
  const path = snapshotRepoPath(params);
  const data = pr ?? await githubRequest<MergeMetadata>(`${path}/pulls/${params.prNumber}`, { token, signal });
  const head = params.mergedCommitSha ?? data.merge_commit_sha;
  if (!head || !SHA.test(head) || data.merge_commit_sha && data.merge_commit_sha !== head) throw new Error("incomplete_snapshot: invalid merged revision");
  let base: string;
  try {
    base = await resolveLandingBase(head, params.headSha, data.commits, async sha => {
      const commit = await githubRequest<{ parents: Array<{ sha: string }> }>(`${path}/git/commits/${sha}`, { token, signal });
      const parents = commit.parents.map(parent => parent.sha);
      if (!parents.every(parent => SHA.test(parent))) throw new Error("Invalid landing commit parent");
      return parents;
    }, async sha => {
      const pulls = await githubRequest<Array<{ number: number; merged_at?: string | null }>>(`${path}/commits/${sha}/pulls`, { token, signal });
      return pulls.some(pull => pull.number === params.prNumber && !!pull.merged_at);
    });
  } catch {
    throw Object.assign(new Error("merged_snapshot_unverified"), { reason: "merged_snapshot_unverified", snapshotStage: "merge-base", snapshotDetail: "missing-merge-base" });
  }
  return { base, mergeBase: base, head };
}

export async function captureMergedReviewSnapshot(params: SnapshotTarget & { mergedCommitSha?: string }, pr?: MergeMetadata): Promise<ReviewSnapshot> {
  return loadMergedSnapshot(params, await getInstallationToken(params.installationId), pr, AbortSignal.timeout(20000));
}

async function withSnapshotGit<T>(params: SnapshotTarget, token: string, revisions: string[],
  consume: (directory: string, env: Record<string, string>, git: GitCommand) => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!revisions.every(revision => SHA.test(revision))) throw new Error("Invalid revision");
  const directory = await mkdtemp(join(tmpdir(), "curator-pr-git-"));
  try {
    const command = (args: string[], env?: Record<string, string | undefined>) => safeGit(directory, args, { env,
      timeoutMs: 180000, signal });
    await snapshotStep("prepare", () => command(["init", "--bare", "--template=", directory]));
    const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: "AUTHORIZATION: basic " + Buffer.from("x-access-token:" + token).toString("base64") };
    await snapshotStep("prepare", async () => {
      await command(["remote", "add", "origin", `https://github.com/${params.owner}/${params.repo}.git`]);
      await command(["config", "remote.origin.promisor", "true"]);
      await command(["config", "remote.origin.partialclonefilter", "blob:none"]);
    });
    await snapshotStep("fetch", () => command(["fetch", "--depth=1", "--no-tags", "--no-recurse-submodules", "--filter=blob:none", "origin",
      ...new Set(revisions)], env));
    return await consume(directory, env, args => command(args, env));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function reviewSnapshotCovers(params: SnapshotTarget, previous: ReviewSnapshot, merged: ReviewSnapshot): Promise<boolean> {
  if (previous.mergeBase === merged.mergeBase && previous.head === merged.head) return true;
  snapshotRepoPath(params);
  const token = await getInstallationToken(params.installationId);
  const signal = AbortSignal.timeout(20000);
  return withSnapshotGit(params, token, [previous.mergeBase, previous.head, merged.mergeBase, merged.head], async (_directory, _env, git) => {
    // Compare every changed path, mode and exact blob, including files excluded from model context.
    const inventory = (snapshot: ReviewSnapshot) => git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-abbrev", "--raw", "-z",
      snapshot.mergeBase, snapshot.head, "--"]);
    return (await inventory(previous)).equals(await inventory(merged));
  }, signal);
}

/** Immutable Git objects, no checkout, no repository code or attribute filters executed. */
export async function withReviewRepository<T>(params: ReviewParams, consume: (repository: ReviewRepository) => Promise<T>, budget?: ExecutionBudget): Promise<T> {
  if (budget && budget.remainingMs <= 0) throw new ExecutionBudgetError("deadline");
  snapshotRepoPath(params);
  const token = await getInstallationToken(params.installationId);
  const signal = budget ? AbortSignal.timeout(Math.max(1, budget.remainingMs)) : undefined;
  const snapshot = params.snapshot ?? (params.mergedCommitSha ? await loadMergedSnapshot(params, token, undefined, signal) : await loadPrSnapshot(params, token, undefined, signal));
  if (snapshot.head !== (params.mergedCommitSha ?? params.headSha)) throw new Error("Invalid snapshot revision");
  const { base, head, mergeBase } = snapshot;
  return withSnapshotGit(params, token, [base, head, mergeBase], async (directory, env) =>
    consume(await openReviewRepository(directory, base, head, env, mergeBase, budget)), signal);
}
