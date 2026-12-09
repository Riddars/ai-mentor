import assert from "node:assert/strict";
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { diffSources, type DiffChange, type ReviewRepository } from "@/lib/curator/pr-full-diff";
import { runPrPipeline } from "@/lib/curator/pr-pipeline";
import { memoryPipelineStore } from "@/lib/curator/pipeline-store";
import { ExecutionBudget } from "@/lib/llm/execution";
import { repairSchema } from "@/lib/curator/schema-repair";
import { measureContext } from "@/lib/curator/context-size";

const changes: DiffChange[] = Array.from({ length: 4 }, (_, i) => ({ oldMode: "100644", newMode: "100644", oldBlob: "c".repeat(40), newBlob: "d".repeat(40), oldPath: `${i}.ts`, newPath: `${i}.ts`, status: "M" }));
const sources = diffSources(Buffer.from(changes.map(c => `diff --git a/${c.newPath} b/${c.newPath}\n--- a/${c.newPath}\n+++ b/${c.newPath}\n@@ -0,0 +1 @@\n+${"x".repeat(8000)}\n`).join("")), changes, "recovery");
const repository: ReviewRepository = { base: "a".repeat(40), head: "b".repeat(40), mergeBase: "a".repeat(40), changes, sources, readFile: async () => null };
const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
const answer = JSON.stringify({ summary: "reviewed", changes: "source contracts", unresolved: [], refresh_overview: null, findings: [] });
const seen: string[] = [];
faux.setResponses(Array.from({ length: 30 }, () => context => {
  seen.push(JSON.stringify(context.messages));
  return fauxAssistantMessage(fauxText(answer));
}));
let unavailable = true;
const primary = { provider: "primary", model: faux.getModel(), contextTokens: 40000,
  stream: ((...args: Parameters<typeof models.streamSimple>) => {
    if (unavailable) { unavailable = false; throw new Error("network outage"); }
    return models.streamSimple(...args);
  }) as typeof models.streamSimple };
const fallback = { ...primary, provider: "fallback", contextTokens: 16000, stream: models.streamSimple.bind(models) };
const memory = memoryPipelineStore();
let interrupt = true;
const saved = { load: memory.load, save: (id: string, hash: string, value: Parameters<typeof memory.save>[2]) => {
  memory.save(id, hash, value);
  if (id.startsWith("pr-node:") && interrupt) { interrupt = false; throw new Error("interruption after first repacked child"); }
} };
const budget = new ExecutionBudget({ maxTokens: 950000, deadlineAt: Date.now() + 60000 });
const options = { repository, primary, fallback, budget, store: saved, outputTokens: 1000, context: "fixture" };
await assert.rejects(runPrPipeline(options), /interruption after first repacked child/);
const first = seen[0], before = seen.length;
const restored = await runPrPipeline(options);
assert.equal(restored.quality, "complete");
assert.ok(seen.length > before, "unfinished children and final integration still execute");
assert.equal(seen.filter(s => s === first).length, 1, "completed replacement child not replayed after restart");
const completed = seen.length;
await runPrPipeline({ ...options, budget: new ExecutionBudget({ maxTokens: 100, deadlineAt: Date.now() + 60000 }) });
assert.equal(seen.length, completed);

const boundarySources = diffSources(Buffer.from(changes.map(c => `diff --git a/${c.newPath} b/${c.newPath}\n--- a/${c.newPath}\n+++ b/${c.newPath}\n@@ -0,0 +1 @@\n+${"x".repeat(30000)}\n`).join("")), changes, "agent-headroom");
const wide = 160000, events: string[] = [];
let boundary = 0;
faux.setResponses([context => {
  boundary = measureContext(context, { contextTokens: wide, outputTokens: 1000 }).required + 64;
  return fauxAssistantMessage(fauxText(answer));
}]);
const boundaryOptions = { ...options, repository: { ...repository, sources: boundarySources }, context: "fixture",
  primary: { ...primary, contextTokens: wide }, fallback: undefined };
const isolatedReview = (contextTokens: number) => ({ ...boundaryOptions,
  primary: { ...primary, contextTokens }, store: memoryPipelineStore(),
  budget: new ExecutionBudget({ maxTokens: 950000, deadlineAt: Date.now() + 60000 }) });
assert.equal((await runPrPipeline(isolatedReview(wide))).quality, "complete");
assert.ok(boundary > 60000 && boundary < wide);
let toolFinalisations = 0;
faux.setResponses(Array.from({ length: 60 }, () => context => {
  if (getCurrentSystemPrompt(context.messages).includes("Сопоставь ВСЕ описания")) return fauxAssistantMessage(fauxText(answer));
  if (context.messages.some(message => message.role === "toolResult")) {
    toolFinalisations++;
    return fauxAssistantMessage(fauxText(answer));
  }
  assert.ok(measureContext(context, { contextTokens: boundary, outputTokens: 1000, headroomTokens: 400 }).fits,
    "a packed boundary request leaves space for the actual Pi envelope and a tool turn");
  return fauxAssistantMessage(fauxToolCall("read_file", { path: "missing.ts" }), { stopReason: "toolUse" });
}));
const boundaryReview = await runPrPipeline({ ...isolatedReview(boundary),
  onEvent: event => { if (typeof event.reason === "string") events.push(event.reason); } });
assert.equal(boundaryReview.quality, "complete");
assert.ok(toolFinalisations > 0);
assert.ok(!events.includes("context_limit"), "tight batches need no context-limit repack after a tool call");

const candidate = {
  prior_id: null, status: "open", area: "code", severity: "important", title: "fixture finding",
  description: "incorrect value", evidence: "added value", impact: "bad output", recommendation: "correct the value",
  verify: "check output", locations: [{ kind: "file", target: changes[0].newPath, detail: "1" }], source_ids: [sources[0].id],
};
const wrongArea = { ...candidate, area: "documentation" };
const withFindings = (findings: object[]) => JSON.stringify({ ...JSON.parse(answer), findings });
faux.setResponses([() => fauxAssistantMessage(fauxText(withFindings([candidate, wrongArea])))]);
let specificRepairs = 0;
const formatted = await runPrPipeline({ ...isolatedReview(wide), repository: { ...repository, changes: [changes[0]], sources: [sources[0]] },
  ask: async (messages, options) => {
    let content: string;
    if (options?.phase === "json_repair") {
      assert.match(messages[0].content, /findings\[1\]\.area: получено «documentation»\. Допустимые значения: .*methodology/);
      assert.equal(messages.some(message => message.content.includes("diff --git")), false);
      if (++specificRepairs === 1) {
        assert.match(messages[0].content, /findings\[0\]\.root_cause: обязательная непустая строка/);
        content = withFindings([{ ...candidate, root_cause: "first cause" }, { ...wrongArea, root_cause: "second cause" }]);
      } else {
        assert.doesNotMatch(messages[0].content, /findings\[0\]\.root_cause: /);
        content = withFindings([{ ...candidate, root_cause: "first cause" }, { ...wrongArea, area: "reproducibility", root_cause: "second cause" }]);
      }
    } else {
      assert.equal(options?.phase, "verify");
      const { candidates } = JSON.parse(messages[1].content.split("\nИсходные материалы:\n")[0]) as { candidates: Array<{ id: string }> };
      content = JSON.stringify({ verdicts: candidates.map(({ id }) => ({ id, status: "confirmed", reason: "fixture verification" })) });
    }
    return { content, provider: "fixture", model: "fixture", usage: { input: 0, output: 0 } };
  },
});
assert.equal(specificRepairs, 2);
assert.equal(formatted.quality, "complete");
assert.deepEqual(formatted.result.findings.map(f => f.area), ["code", "reproducibility"]);

let repairs = 0;
const schemaStore = memoryPipelineStore();
const invalid = { content: "invalid", provider: "fixture", model: "fixture", usage: { input: 0, output: 0 } };
const repairOptions = { id: "fixture", hash: "same", schema: '{"ok":true}', limits: { contextTokens: 16000, outputTokens: 1000 },
  budget, reserve: 0, store: schemaStore, ask: async (messages: Array<{ content: string }>) => {
    repairs++; assert.ok(!messages.some(m => m.content.includes("diff --git")), "repairs never replay repository");
    return invalid;
  } };
await repairSchema(invalid, () => null, repairOptions);
await repairSchema(invalid, () => null, repairOptions);
assert.equal(repairs, 2, "two format repairs total, not two per process restart");
console.log("ok PR recovery: smaller fallback replan, durable failed-parent replacement, completed siblings reused, bounded schema repair across restarts");
