import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ReviewRepository } from "@/lib/curator/pr-full-diff";
import { reviewFileExclusion } from "@/lib/curator/snapshot-policy";
import { notebookCells } from "@/lib/curator/notebook";
import { measureContext, type ContextLimits } from "@/lib/curator/context-size";
import { ExecutionBudgetError, type ExecutionBudget } from "@/lib/llm/execution";

export const FILE_POLICY_DENIAL = "file policy: contents not transmitted";

export interface ReadWholeFileResult {
  status: "ok" | "denied" | "already_available";
  path: string;
  revision: "head" | "base";
  sha?: string;
  blob?: string;
  text?: string;
  from?: number;
  to?: number;
  reason?: string;
}
export function fileKey(file: Pick<ReadWholeFileResult, "path" | "revision" | "from" | "to">) {
  return JSON.stringify(file.from === undefined ? [file.path, file.revision] : [file.path, file.revision, file.from, file.to]);
}
function coveringRead(files: Iterable<ReadWholeFileResult>, path: string, revision: "head" | "base", from: number, to: number) {
  const parts = [...files].filter(f => f.path === path && f.revision === revision && f.from !== undefined && f.to !== undefined);
  for (const part of parts.sort((a, b) => a.from! - b.from!)) {
    if (part.from! > from) return;
    if (part.to! >= to) return part;
    from = Math.max(from, part.to! + 1);
  }
}
export interface WholeFileReaderOptions {
  repository: ReviewRepository;
  limits: ContextLimits;
  budget: ExecutionBudget;
  /** Exact next request candidate, with the prospective tool result included. */
  withResult(result: ReadWholeFileResult): unknown;
  futureReserve(): number;
  /** Agent exploration needs next answer + finalisation + verification; a fixed verifier needs one. */
  completionRequests?: number;
  available?: Map<string, ReadWholeFileResult>;
}
export function fileHistory(available = new Map<string, ReadWholeFileResult>()) {
  let repeats = 0;
  const denied: ReadWholeFileResult[] = [];
  function remember(result: ReadWholeFileResult) {
    if (result.status === "ok") {
      available.set(fileKey(result), result);
      repeats = 0;
      for (let i = denied.length - 1; i >= 0; i--) {
        const d = denied[i];
        if (d.path === result.path && d.revision === result.revision && d.reason?.includes("exceeds_remaining_context") &&
          (d.from === undefined || result.from === undefined || coveringRead(available.values(), d.path, d.revision, d.from, d.to!))) denied.splice(i, 1);
      }
    } else {
      repeats++;
      if (result.status === "denied") denied.push(result);
    }
    return result;
  }
  // Pi reports rejected arguments and blocked tool calls before the reader can record them.
  function recordToolError(message: AgentMessage) {
    if (message.role !== "toolResult" || message.toolName !== "read_file" || !message.isError) return false;
    const first = message.content[0];
    if (first?.type === "text" && first.text.trimStart().startsWith("{")) return false;
    repeats++;
    return true;
  }
  function restore(messages: AgentMessage[]) {
    for (const message of messages) {
      if (message.role !== "toolResult" || message.toolName !== "read_file" || recordToolError(message)) continue;
      const text = message.content.map(c => c.type === "text" ? c.text : "").join("");
      const result = JSON.parse(text) as ReadWholeFileResult;
      if (result.status === "ok" && typeof result.text !== "string") throw new Error("Invalid file checkpoint");
      remember(result);
    }
  }
  return { available, denied, remember, restore, recordToolError, get stalled() { return repeats >= 2; } };
}
export function createWholeFileReader(options: WholeFileReaderOptions) {
  const history = fileHistory(options.available);
  const { available, remember } = history;
  return { ...history, get stalled() { return history.stalled; },
    async read(path: string, revision: "head" | "base" = "head", from?: number, to?: number): Promise<ReadWholeFileResult> {
      const refuse = (reason: string): ReadWholeFileResult => { const result: ReadWholeFileResult = { status: "denied", path, revision, from, to, reason };
        return remember(result); };
      if (from !== undefined || to !== undefined) {
        if (from === undefined || to === undefined || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from || to - from >= 500) return refuse("invalid_range");
      }
      if (typeof path !== "string" || !["head", "base"].includes(revision)) return refuse("invalid_request");
      const exclusion = reviewFileExclusion(path, options.repository.changes);
      if (exclusion) return refuse(`${FILE_POLICY_DENIAL} (${exclusion})`);
      const existing = available.get(fileKey({ path, revision })) ??
        (from === undefined ? undefined : coveringRead(available.values(), path, revision, from, to!));
      if (existing) return remember({ status: "already_available", path, revision, from, to, sha: existing.sha, blob: existing.blob, reason: "requested content already in conversation" });
      let file;
      try { file = await options.repository.readFile(path, revision); }
      catch (error) { if (error instanceof ExecutionBudgetError) throw error; return refuse("file_unavailable_or_exceeds_safe_loading_limit"); }
      if (!file) return refuse("file_not_found_or_not_regular");
      let raw: string;
      try {
        if (file.bytes.includes(0)) throw new Error("binary");
        raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes);
      } catch { return refuse("binary_or_unsupported_encoding"); }
      if (/\.ipynb$/i.test(path)) {
        const cells = notebookCells(raw);
        if (cells === null) return refuse("invalid_notebook");
        raw = cells;
      }
      const result: ReadWholeFileResult = { status: "ok", path, revision, sha: file.revision, blob: file.blob, text: raw };
      if (from !== undefined && to !== undefined) {
        const lines = raw.split("\n");
        if (from > lines.length) return refuse("range_outside_file");
        result.from = from;
        result.to = Math.min(to, lines.length);
        if (result.to < to && coveringRead(available.values(), path, revision, from, result.to))
          return remember({ status: "already_available", path, revision, from, to: result.to });
        raw = lines.slice(from - 1, result.to).join("\n");
        result.text = raw;
      }
      if (!measureContext(options.withResult(result), options.limits).fits) return refuse("whole_file_exceeds_remaining_context");
      // Numbering is presentation, not clipping: every original line, including an empty final one.
      result.text = raw.split("\n").map((line, index) => `${index + (from ?? 1)}\t${line}`).join("\n");
      const measurement = measureContext(options.withResult(result), options.limits);
      if (!measurement.fits) return refuse("whole_numbered_file_exceeds_remaining_context");
      // Next answer, finalisation and independent verification all resend the accumulated context.
      const requests = options.completionRequests ?? 3;
      if (!Number.isSafeInteger(requests) || requests < 1) throw new Error("Invalid completion request reserve");
      const required = requests * measurement.required + options.futureReserve();
      if (required > options.budget.remainingTokens) return refuse("insufficient_budget_for_whole_file_and_completion");
      return remember(result);
    } };
}
