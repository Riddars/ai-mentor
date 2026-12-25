import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { chat, LlmRequestError, type ChatMessage, type ChatOptions, type ChatResult } from "@/lib/llm/chat";
import { ExecutionBudget } from "@/lib/llm/execution";
import { addSpend, emptySpend, type Spend } from "@/lib/llm/spend";
import { notebookCells } from "@/lib/curator/notebook";
import { projectExclusion, snapshotExclusion } from "@/lib/curator/snapshot-policy";
import { lineRange } from "@/lib/curator/scope";
import { verifyPrompt } from "@/lib/curator/prompts";
import type { ReconcileResult, ReconciledFinding } from "@/lib/curator/store";

// Second look at new findings against the real repository text. First our code checks that
// every cited file:lines exists; a finding whose citations all lead nowhere is dropped. Then a
// short model request sees the findings with the actual cited lines (not the agent's quotes)
// and drops what they do not support. If that check fails, findings are kept.

const CONTEXT_LINES = 3;
const MAX_EXCERPT_LINES = 60;
const MAX_LINE_CHARS = 500;
const MAX_FINDINGS_CHARS = 120_000;
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const DOC_CHARS = 6_000;

export interface DroppedFinding {
  title: string;
  reason: string;
}

export interface VerifyOutcome {
  result: ReconcileResult;
  dropped: DroppedFinding[];
  /** False when the model check did not run or its answer could not be read. */
  checked: boolean;
  /** Tokens spent by every provider attempt, including failed answers. */
  tokens: Spend;
}

/** Lines of a repository file as the agent saw them; null if missing or not text. */
async function fileLines(root: string, target: string, overview = false): Promise<string[] | null> {
  try {
    const realRoot = await realpath(root);
    const full = await realpath(resolve(realRoot, target.replace(/^\/+/, "")));
    if (!full.startsWith(realRoot + sep)) return null;
    const size = (await stat(full)).size;
    const exclude = overview ? (path: string) => projectExclusion(path, size) : snapshotExclusion;
    if (size > MAX_TEXT_BYTES || exclude(target) || exclude(full.slice(realRoot.length + 1).split(sep).join("/"))) return null;
    const raw = await readFile(full, "utf8");
    if (target.toLowerCase().endsWith(".ipynb")) return notebookCells(raw)?.split("\n") ?? null;
    return raw.includes("\0") ? null : raw.split(/\r?\n/);
  } catch {
    return null;
  }
}

interface Checked {
  excerpts: string[];
  broken: string[];
  fileCitations: number;
}

async function checkCitations(root: string, finding: ReconciledFinding, overview: boolean): Promise<Checked> {
  const out: Checked = { excerpts: [], broken: [], fileCitations: 0 };
  for (const location of finding.locations ?? []) {
    if (location.kind !== "file") continue;
    out.fileCitations += 1;
    const where = `${location.target}${location.detail ? `:${location.detail}` : ""}`;
    const lines = await fileLines(root, location.target, overview);
    if (lines === null) {
      out.broken.push(`${where} — файла нет`);
      continue;
    }
    const range = lineRange(location.detail);
    if (range && range.from > lines.length) {
      out.broken.push(`${where} — в файле ${lines.length} строк`);
      continue;
    }
    const from = Math.max(1, (range?.from ?? 1) - CONTEXT_LINES);
    const to = Math.min(lines.length, (range?.to ?? MAX_EXCERPT_LINES) + CONTEXT_LINES, from + MAX_EXCERPT_LINES - 1);
    const body = lines
      .slice(from - 1, to)
      .map((line, i) => `${from + i}\t${line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line}`)
      .join("\n");
    out.excerpts.push(`--- ${location.target}, строки ${from}–${to} ---\n${body}`);
  }
  return out;
}

async function readDoc(root: string, name: string): Promise<string> {
  const lines = await fileLines(root, name);
  if (lines === null) return `${name}: нет в репозитории.`;
  const text = lines.join("\n");
  return `${name}:\n${text.length > DOC_CHARS ? `${text.slice(0, DOC_CHARS)}\n…(обрезано)` : text}`;
}

function parseVerdicts(raw: string, expected: number): Map<number, { keep: boolean; reason: string }> | null {
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first === -1 || last <= first) return null;
  try {
    const data = JSON.parse(raw.slice(first, last + 1)) as { verdicts?: unknown };
    if (!Array.isArray(data.verdicts)) return null;
    const out = new Map<number, { keep: boolean; reason: string }>();
    for (const item of data.verdicts) {
      if (!item || typeof item !== "object") return null;
      const v = item as Record<string, unknown>;
      if (typeof v.index !== "number" || !Number.isInteger(v.index) || v.index < 0 || v.index >= expected ||
        out.has(v.index) || typeof v.keep !== "boolean") return null;
      out.set(v.index, { keep: v.keep, reason: typeof v.reason === "string" ? v.reason : "" });
    }
    return out.size === expected ? out : null;
  } catch {
    return null;
  }
}

/** Check the new findings of a review against the repository copy at `root`. */
export async function verifyFindings(
  result: ReconcileResult,
  root: string,
  ask: (messages: ChatMessage[], options?: ChatOptions) => Promise<ChatResult> = chat,
  options: ChatOptions | ExecutionBudget = {},
  overview = false,
): Promise<VerifyOutcome> {
  const dropped: DroppedFinding[] = [];
  const drop = new Set<number>();
  const candidates: Array<{ index: number; finding: ReconciledFinding; excerpts: string[] }> = [];

  for (const [index, finding] of result.findings.entries()) {
    if (finding.priorId !== null) continue;
    const checked = await checkCitations(root, finding, overview);
    if (checked.fileCitations > 0 && checked.broken.length === checked.fileCitations) {
      drop.add(index);
      dropped.push({ title: finding.title, reason: `указанные места не существуют: ${checked.broken.join("; ")}` });
      continue;
    }
    candidates.push({ index, finding, excerpts: checked.excerpts });
  }

  let checkedByModel = candidates.length === 0;
  let tokens = emptySpend();
  if (candidates.length > 0) {
    const findingsText = candidates
      .map(({ finding, excerpts }, n) =>
        [
          `### Находка ${n}: ${finding.title}`,
          `Область: ${finding.area ?? "?"}, серьёзность: ${finding.severity ?? "?"}`,
          `Описание: ${finding.description ?? ""}`,
          `Подтверждение ревьюера: ${finding.evidence ?? ""}`,
          excerpts.length > 0 ? `Настоящий текст указанных мест:\n${excerpts.join("\n")}` : "Мест в файлах не указано.",
        ].join("\n"),
      )
      .join("\n\n");
    const messages: ChatMessage[] = [
      { role: "system", content: verifyPrompt() },
      {
        role: "user",
        content:
          `${await readDoc(root, "README.md")}\n\n${await readDoc(root, "RESEARCH.md")}\n\n` +
          `${await readDoc(root, "PLAN.md")}\n\n` +
          `=== НАХОДКИ ===\n\n${
            findingsText.length > MAX_FINDINGS_CHARS ? `${findingsText.slice(0, MAX_FINDINGS_CHARS)}\n…(обрезано)` : findingsText
          }`,
      },
    ];
    try {
      const settings = options instanceof ExecutionBudget ? { budget: options } : options;
      const answer = await ask(messages, { ...settings, phase: "verify" });
      tokens = addSpend(tokens, answer.usage, answer.provider);
      const verdicts = parseVerdicts(answer.content, candidates.length);
      if (verdicts && findingsText.length <= MAX_FINDINGS_CHARS) {
        checkedByModel = true;
        candidates.forEach(({ index, finding }, n) => {
          const verdict = verdicts.get(n);
          if (verdict && !verdict.keep) {
            drop.add(index);
            dropped.push({ title: finding.title, reason: verdict.reason || "не подтверждена текстом файлов" });
          }
        });
      }
    } catch (error) {
      if (error instanceof LlmRequestError) addSpend(tokens, error.usage, error.calls.at(-1)?.provider ?? "unknown");
      console.warn("[verify] the model check failed, findings are kept:", error);
    }
  }

  return {
    result: { ...result, findings: result.findings.filter((_, index) => !drop.has(index)) },
    dropped,
    checked: checkedByModel,
    tokens,
  };
}
