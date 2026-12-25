import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { downloadTextSnapshot, SnapshotBlocked } from "@/lib/agent/text-snapshot";
import { extractTarball, listRepoFiles } from "@/lib/agent/workspace";
import { repositoryInventory } from "@/lib/curator/repository-inventory";
import { projectExclusion, snapshotExclusion } from "@/lib/curator/snapshot-policy";
import { createToolLog, createTools } from "@/lib/agent/tools.mts";
import { runAgentWithFallback } from "@/lib/agent/run";
import { ExecutionBudget, type LlmCallRecord } from "@/lib/llm/execution";

const temp = await mkdtemp(join(tmpdir(), "tree-review-"));
const original = globalThis.fetch;
try {
  const inputs = new Map([
    ["literature/Aptamer_Design_Architectures/PDFs/!Модели_для_генерации_аптамеров.md", "описание"],
    ["literature/Aptamer_validation_pipelines/Аptamer_validation_stage_I.md", "test"],
    ["a/".repeat(90) + "notes.md", "long path"],
    ["src/main.py", "x".repeat(250 * 1024)],
    ["results/audit.json", '{"count":5}'], ["src/results/metrics.json", '{"count":8}'],
    ...Array.from({ length: 85 }, (_, i): [string, string] => [`data/${i}.md`, String(i)]),
  ]);
  const blobs = new Map<string, Buffer>();
  const entries = Array.from(inputs, ([path, text]) => {
    const body = Buffer.from(text);
    const sha = createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
    blobs.set(sha, body);
    return { type: "blob", mode: "100644", sha, path, size: body.length };
  });
  const excluded = ["data/10GB.csv", ".env", "credentials/key.py", "key.pem", "untrusted.json", "other/results/metrics.json"]
    .map(path => ({ ...entries[0], path, size: 10 * 1024 ** 3, sha: "a".repeat(40) }));
  let tree = [...entries, ...excluded, { ...entries[0], path: "link.py", mode: "120000" }];
  let truncated = false, corrupt = false, reads = 0;
  globalThis.fetch = async url => {
    if (String(url).includes("/git/trees/")) return Response.json({ tree, truncated });
    const blob = blobs.get(String(url).split("/").at(-1)!);
    assert.ok(blob, "excluded paths must not be fetched");
    reads++;
    return Response.json({ encoding: "base64", content: (corrupt ? Buffer.from("wrong") : blob).toString("base64") });
  };
  const load = (name: string) => downloadTextSnapshot("/repos/o/r", "a".repeat(40), "fixture", join(temp, name));
  await load("snapshot.tar");
  assert.equal(reads, inputs.size);
  const root = join(temp,"repo"), scratch = join(temp,"views");
  await mkdir(root); await mkdir(scratch);
  assert.deepEqual(await extractTarball(join(temp,"snapshot.tar"),root), { skipped: [], stoppedOn: null });
  assert.equal((await listRepoFiles(root)).length, inputs.size);
  for (const [path, content] of inputs) assert.equal(await readFile(join(root,path),"utf8"), content);
  assert.equal((await repositoryInventory(root,"test",scratch)).excluded.length,0);
  const read = (overview: boolean) => createTools(root, createToolLog(), overview)
    .find(t => t.name === "read_file")!.execute("read", { path: "results/audit.json" } as never);
  assert.match(JSON.stringify(await read(true)), /count/);
  await assert.rejects(Promise.resolve(read(false)), /excluded by policy/);
  assert.ok(snapshotExclusion("results/metrics.json"));
  assert.ok(projectExclusion("results/metrics.json", 192*1024+1));
  truncated = true;
  await assert.rejects(load("truncated"), SnapshotBlocked);
  truncated = false;
  for (const invalid of [{size: 51*1024**2},{path:"../unsafe.md"}]) {
    tree = [...entries, { ...entries[0], ...invalid }];
    await assert.rejects(load("invalid"), SnapshotBlocked);
  }
  assert.equal(reads, inputs.size, "reject impossible plans before blob requests");
  tree = [entries[0]]; corrupt = true;
  await assert.rejects(load("corrupt"), /mismatch/);
} finally {
  globalThis.fetch = original;
  await rm(temp,{recursive:true,force:true});
}
const events: LlmCallRecord[] = [];
const budget = new ExecutionBudget({maxTokens:950000,deadlineAt:Date.now()+60000,onCall:c=>events.push(c)});
await runAgentWithFallback({type:"run",root:"dummy",tarPath:"dummy",userPrompt:"test",systemPrompt:"test",changed:[],
  model:{model:"fake",baseUrl:"fake"},limits:{maxTokens:950000,maxToolCalls:60,timeoutMs:60000}},
  {provider:"fixture",apiKey:"fixture"},undefined,undefined,async (_request,_key,_current,progress) => {
    const calls: LlmCallRecord[] = [];
    for(let i=0;i<37;i++){
      calls.push({id:String(i),phase:"research",model:"fake",provider:"fixture",startedAt:i,status:"started",inputTokens:0,outputTokens:0,usageSource:"unknown"});
      for(const status of ["started","succeeded"] as const){
        calls[i]={...calls[i],status,inputTokens:status==="started"?0:100};
        for(let j=0;j<3;j++) progress?.({type:"progress",tokensIn:i*100+calls[i].inputTokens,tokensOut:0,
          diagnostics:{version:1,unknownTokens:0,calls}});
      }
    }
    return {type:"result",text:"ok",error:null,steps:37,tokensIn:3700,tokensOut:0,toolCalls:0,viewed:[],skipped:[],
      partialCopy:null,transcript:"",diagnostics:{version:1,calls,unknownTokens:0}};
  },budget);
assert.equal(events.length,74);
assert.equal(budget.spent.input,3700);
console.log("ok selective Git tree, PAX, reports, integrity, oversized inputs and 37 calls / 74 transitions");
