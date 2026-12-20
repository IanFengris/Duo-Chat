import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ModelInfo, TurnResult } from "../src/core/types";
import { JobManager, type RunSub, type SubJob } from "../src/delegation/jobs";
import { startDelegateServer } from "../src/delegation/mcpServer";

const MODELS: ModelInfo[] = [
  { provider: "claude", id: "opus", label: "Opus" },
  { provider: "codex", id: "gpt", label: "GPT" },
];
const resolve = (n: string) => MODELS.find((m) => m.id === n);
const ok = (text: string): TurnResult => ({ text, incomplete: false });
const tick = () => new Promise((r) => setTimeout(r, 10));
const base = { context: "", expected: "" };

/** Fake runSub whose answers the test releases one by one. */
function controlled() {
  const calls: { job: SubJob; signal: AbortSignal; finish: (r: TurnResult) => void }[] = [];
  const run: RunSub = (job, ctl) =>
    new Promise((resolveRun) => calls.push({ job, signal: ctl.signal, finish: resolveRun }));
  return { calls, run };
}

test("swapped answer order assigns results correctly", async () => {
  const { calls, run } = controlled();
  const m = new JobManager(run, resolve);
  const a = m.start({ model: "opus", task: "A", ...base }).jobId;
  const b = m.start({ model: "gpt", task: "B", ...base }).jobId;
  assert.equal(m.result(a)?.state, "running");
  calls[1].finish(ok("Antwort B"));
  calls[0].finish(ok("Antwort A"));
  await tick();
  assert.equal(m.result(a)?.text, "Antwort A");
  assert.equal(m.result(b)?.text, "Antwort B");
  assert.equal(calls[1].job.provider, "codex");
});

test("cancel: first requested, then confirmed", async () => {
  const { calls, run } = controlled();
  const m = new JobManager(run, resolve);
  const id = m.start({ model: "opus", task: "A", ...base }).jobId;
  m.cancel(id);
  assert.equal(m.status(id)?.state, "running");
  assert.equal(m.status(id)?.cancelRequested, true);
  assert.equal(calls[0].signal.aborted, true);
  calls[0].finish({ text: "", incomplete: true });
  await tick();
  assert.equal(m.status(id)?.state, "cancelled");
});

test("unknown model fails immediately", () => {
  const m = new JobManager(async () => ok(""), resolve);
  const id = m.start({ model: "nix", task: "A", ...base }).jobId;
  assert.equal(m.result(id)?.state, "failed");
  assert.match(m.result(id)!.text, /Unknown model "nix"/);
});

test("maxParallel limits, queue moves up", async () => {
  const { calls, run } = controlled();
  const m = new JobManager(run, resolve, { maxParallel: 2 });
  const ids = [1, 2, 3].map((i) => m.start({ model: "opus", task: `T${i}`, ...base }).jobId);
  assert.equal(calls.length, 2);
  assert.equal(m.result(ids[2])?.state, "running"); // waiting, "running" to the outside
  calls[0].finish(ok("x"));
  await tick();
  assert.equal(calls.length, 3);
});

test("write jobs run one after another, read jobs in parallel", async () => {
  const { calls, run } = controlled();
  const m = new JobManager(run, resolve, { cwd: "/p" });
  m.start({ model: "opus", task: "W1", write: true, ...base });
  m.start({ model: "opus", task: "W2", write: true, ...base });
  m.start({ model: "opus", task: "R", ...base });
  assert.deepEqual(calls.map((c) => c.job.task), ["W1", "R"]);
  calls[0].finish(ok("x"));
  await tick();
  assert.deepEqual(calls.map((c) => c.job.task), ["W1", "R", "W2"]);
});

test("MCP end-to-end over a real HTTP server", async () => {
  const { calls, run } = controlled();
  const m = new JobManager(run, resolve);
  const srv = await startDelegateServer(m, () => MODELS);
  const client = new Client({ name: "test", version: "1" });
  try {
    assert.equal((await fetch(srv.url.replace(srv.token, "falsch"), { method: "POST" })).status, 404);
    await client.connect(new StreamableHTTPClientTransport(new URL(srv.url)));
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["delegate_cancel", "delegate_result", "delegate_start", "delegate_status", "list_models"]);

    const text = (r: any) => JSON.parse(r.content[0].text);
    const { jobId } = text(await client.callTool({ name: "delegate_start", arguments: { model: "gpt", task: "T", context: "c", expected: "e" } }));
    assert.equal(text(await client.callTool({ name: "delegate_result", arguments: { jobId } })).state, "running");
    calls[0].finish(ok("fertig"));
    await tick();
    assert.deepEqual(text(await client.callTool({ name: "delegate_result", arguments: { jobId } })), { state: "done", text: "fertig" });
    assert.equal(text(await client.callTool({ name: "list_models", arguments: {} })).length, 2);
  } finally {
    await client.close();
    await srv.close();
  }
});
