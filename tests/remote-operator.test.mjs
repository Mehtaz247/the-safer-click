import test from "node:test";
import assert from "node:assert/strict";
import {
  containsPossibleSecret,
  evaluateBudget,
  extractOutputText,
  isAllowedMutationPath,
  isPrimarySourceUrl,
  selectQueueItem,
  researchReadiness,
  reconcileReservation,
  summarizeUsage,
  validateDecision
} from "../engine/remote-operator-lib.mjs";
import { applyDecision } from "../ops/remote-operator.mjs";
import { access, rm } from "node:fs/promises";
import path from "node:path";
import { root } from "../engine/lib.mjs";

test("update context reserves the complete selected article before optional files", async () => {
  const {collectFiles} = await import("../ops/remote-operator.mjs");
  const {readFile} = await import("node:fs/promises");
  const files = await collectFiles({targetSlug:"new-sign-in-alert"});
  assert.equal(files["content/articles/new-sign-in-alert.json"], await readFile(`${root}/content/articles/new-sign-in-alert.json`,"utf8"));
  assert.ok(files["engine/validate.mjs"]);
  assert.ok(files["EDITORIAL_POLICY.md"]);
  assert.ok(Object.values(files).reduce((size,content)=>size+content.length,0)<=32_000);
});

test("editorial completion closes the selected queue item and reconciles article counts atomically", async () => {
  const { finalizeEditorialDecision } = await import("../engine/remote-operator-lib.mjs");
  assert.equal(typeof finalizeEditorialDecision, "function");
  const article = {slug:"new-guide",title:"A distinct reader question"};
  const decision = {operation:"publish_article", files:[{path:"content/articles/new-guide.json",action:"write",content:JSON.stringify(article)}]};
  const result = finalizeEditorialDecision(decision, {id:"queued"}, {items:[{id:"queued",status:"idea"}]}, {cumulative:{publishedArticles:1,knownSearchClicks:null}}, [{slug:"old-guide",title:"Existing question"}], "2026-11-24");
  const queue = JSON.parse(result.files.find(f=>f.path==="state/queue.json").content);
  assert.equal(queue.items[0].status,"published");
  assert.equal(queue.items[0].publishedSlug,"new-guide");
  const metrics = JSON.parse(result.files.find(f=>f.path==="state/metrics.json").content);
  assert.equal(metrics.cumulative.publishedArticles,2);
  assert.equal(metrics.cumulative.knownSearchClicks,null);
  const withNextTopic = {...decision, files:[...decision.files,{path:"state/queue.json",action:"write",content:JSON.stringify({items:[{id:"queued",status:"idea"},{id:"next",status:"idea"}]})}]};
  const completed = finalizeEditorialDecision(withNextTopic,{id:"queued"},{items:[{id:"queued"}]},{cumulative:{}},[],"2026-11-24");
  const nextQueue = JSON.parse(completed.files.find(f=>f.path==="state/queue.json").content);
  assert.equal(nextQueue.items.find(entry=>entry.id==="next")?.status,"idea");
  assert.equal(nextQueue.items.find(entry=>entry.id==="queued").status,"published");
  assert.throws(()=>finalizeEditorialDecision(decision,{id:"queued"},{items:[{id:"queued"}]},{cumulative:{}},[{slug:"another-slug",title:article.title}],"2026-11-24"),/duplicate/i);
});

test("research retrieval distinguishes HTTP rejection, content type, and network failure without logging bodies", async () => {
  const { fetchRaw } = await import("../ops/remote-operator.mjs");
  assert.equal(typeof fetchRaw, "function");
  for (const [response, reason] of [
    [new Response("private failure body", {status:403}), "http-error"],
    [new Response("binary", {headers:{"content-type":"application/pdf"}}), "unsupported-content-type"],
    [new Response("<p>Official guidance</p>", {headers:{"content-type":"text/html"}}), "retrieved"]
  ]) {
    const diagnostics = [];
    const raw = await fetchRaw("https://support.apple.com/test?secret=omit", {diagnostics, fetchImpl:async () => response});
    assert.equal(diagnostics[0].reason, reason);
    assert.equal(diagnostics[0].url, "https://support.apple.com/test");
    assert.ok(!JSON.stringify(diagnostics).includes("private failure body"));
    assert.equal(raw !== null, reason === "retrieved");
  }
  const diagnostics = [];
  assert.equal(await fetchRaw("https://support.apple.com/test", {diagnostics, fetchImpl:async () => {throw new Error("sensitive network details");}}), null);
  assert.equal(diagnostics[0].reason, "network-error");
  assert.ok(!JSON.stringify(diagnostics).includes("sensitive"));
});

test("bounded operator context includes validation and a complete article example", async () => {
  const operator = await import("../ops/remote-operator.mjs");
  assert.equal(typeof operator.collectFiles, "function");
  const files = await operator.collectFiles();
  assert.ok(files["EDITORIAL_POLICY.md"]);
  assert.ok(files["engine/validate.mjs"]);
  const examples = Object.keys(files).filter((name) => name.startsWith("content/articles/"));
  assert.ok(examples.length >= 1, "article examples must survive context pressure");
  assert.ok(JSON.parse(files[examples[0]]).slug);
  assert.ok(Object.values(files).reduce((size, content) => size + content.length, 0) <= 32_000);
});

test("queue routing excludes completed reviews and identifies operational work", () => {
  const items = [{id:"done",status:"reviewed",priority:100}, {id:"ops",status:"idea",kind:"operational",priority:99}, {id:"guide",status:"idea",priority:80}];
  assert.equal(selectQueueItem(items).id, "ops");
  assert.deepEqual(researchReadiness(selectQueueItem(items), []), {allowed:false, reason:"operational-task"});
  assert.equal(selectQueueItem([{status:"published"}, {status:"retired"}, {status:"blocked"}, {status:"completed"}]), null);
});

test("research gate prevents API work without two distinct approved sources", () => {
  const item = {kind:"editorial"};
  const url = "https://support.google.com/accounts/answer/13533235";
  assert.equal(researchReadiness(null, []).allowed, false);
  assert.equal(researchReadiness(item, [{url}]).allowed, false);
  assert.equal(researchReadiness(item, [{url}, {url}]).allowed, false);
  assert.equal(researchReadiness(item, [{url}, {url:"https://support.apple.com/en-us/102571"}]).allowed, true);
});

test("Australian government sources are recognized without accepting suffix impersonation", () => {
  assert.equal(isPrimarySourceUrl("https://www.cyber.gov.au/threats/types-threats/phishing"), true);
  assert.equal(isPrimarySourceUrl("https://cyber.gov.au.attacker.example/"), false);
  assert.equal(isPrimarySourceUrl("http://www.cyber.gov.au/"), false);
});

test("remote operator protects its scheduler, kernel, credentials, and spending controls", () => {
  for (const target of [
    ".github/workflows/operator.yml",
    "ops/remote-operator.mjs",
    "engine/remote-operator-lib.mjs",
    "ops/publish.sh",
    "state/operator.json",
    "state/runs.jsonl",
    ".env.local",
    "../outside"
  ]) assert.equal(isAllowedMutationPath(target), false, target);
  for (const target of [
    "content/articles/example.json",
    "state/strategy.json",
    "prompts/remote-operator.md",
    "engine/build.mjs",
    "assets/style.css",
    "tests/example.test.mjs"
  ]) assert.equal(isAllowedMutationPath(target), true, target);
});

test("remote operator budget requires explicit enablement, a positive cap, and a full reservation", () => {
  const base = { api: { enabled: false, monthlyBudgetUsd: 0, estimatedSpendUsd: 0, budgetMonth: "2026-09", maxReservedCostPerCycleUsd: 0.25 } };
  assert.equal(evaluateBudget(base, new Date("2026-09-01T00:00:00Z")).allowed, false);
  const enabled = { api: { ...base.api, enabled: true, monthlyBudgetUsd: 1 } };
  assert.equal(evaluateBudget(enabled, new Date("2026-09-01T00:00:00Z")).allowed, true);
  const exhausted = { api: { ...enabled.api, estimatedSpendUsd: 0.9 } };
  assert.equal(evaluateBudget(exhausted, new Date("2026-09-01T00:00:00Z")).allowed, false);
});

test("GPT-5.6 Terra usage is recorded at approved token prices and replaces the reservation", () => {
  const usage = summarizeUsage("gpt-5.6-terra", {
    input_tokens: 10_000,
    output_tokens: 2_000,
    total_tokens: 12_000,
    input_tokens_details: { cached_tokens: 4_000 }
  });
  assert.deepEqual(usage, {
    inputTokens: 10_000,
    cachedInputTokens: 4_000,
    outputTokens: 2_000,
    totalTokens: 12_000,
    estimatedCostUsd: 0.0368
  });
  const api = reconcileReservation({ estimatedSpendUsd: 1.25 }, 0.25, usage.estimatedCostUsd);
  assert.equal(api.estimatedSpendUsd, 1.0368);
  assert.throws(() => summarizeUsage("unapproved-fallback", {}));
});

test("structured output extraction does not assume the first response item is a message", () => {
  const response = { output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "{\"operation\":\"hold\"}" }] }] };
  assert.equal(extractOutputText(response), '{"operation":"hold"}');
});

test("decision validation permits bounded writes and rejects secrets", () => {
  const decision = validateDecision({ operation: "code_change", summary: "Improve checks", rationale: "A failing edge case", files: [{ path: "tests/edge.test.mjs", action: "write", content: "test();" }] });
  assert.equal(decision.files[0].path, "tests/edge.test.mjs");
  assert.equal(containsPossibleSecret("OPENAI_API_KEY=$OPENAI_API_KEY"), false);
  assert.equal(containsPossibleSecret("OPENAI_API_KEY=secret-value"), true);
  assert.throws(() => validateDecision({ operation: "code_change", summary: "Bad", rationale: "Bad", files: [{ path: "state/operator.json", action: "write", content: "{}" }] }));
});

test("failed verification rolls back every proposed write", async () => {
  const relative = `tests/.rollback-probe-${process.pid}.txt`;
  const target = path.join(root, relative);
  await rm(target, { force: true });
  const decision = validateDecision({ operation: "code_change", summary: "Probe rollback", rationale: "Test transaction safety", files: [{ path: relative, action: "write", content: "temporary" }] });
  await assert.rejects(() => applyDecision(decision, async () => { throw new Error("intentional verification failure"); }));
  await assert.rejects(() => access(target));
});
