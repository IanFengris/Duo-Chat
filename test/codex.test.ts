import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { CodexProvider, policyForMode } from "../src/providers/codex";
import { JsonRpcClient } from "../src/providers/jsonrpc";

test("Codex sends the full context when resume fails", async () => {
  const provider = new CodexProvider();
  const methods: string[] = [];
  let prompt: string | undefined;
  Object.assign(provider, {
    async rpc(method: string, params: { input: { text: string }[] }) {
      methods.push(method);
      if (method === "thread/resume") throw new Error("Thread fehlt");
      if (method === "thread/start") return { thread: { id: "new-thread" } };
      prompt = params.input[0].text;
      throw new Error("Ende des Testturns");
    },
  });
  await provider.runTurn({
    prompt: "Neue Frage", fallbackPrompt: "Bisheriger Verlauf und neue Frage", sessionId: "old-thread",
    model: "mock", mode: "plan", cwd: process.cwd(), agentLabel: "Test",
    onEvent() {}, approve: async () => false, signal: new AbortController().signal,
  });
  assert.deepEqual(methods, ["thread/resume", "thread/start", "turn/start"]);
  assert.equal(prompt, "Bisheriger Verlauf und neue Frage");
});

function compactThread() {
  const provider = new CodexProvider();
  const ctl = new AbortController();
  const methods: string[] = [];
  const notify = (method: string, data: object) =>
    (provider as any).onNotification(method, { threadId: "thread", ...data });
  Object.assign(provider, {
    async rpc(method: string) {
      methods.push(method);
      if (method === "thread/resume") return { thread: { id: "thread" } };
      return {};
    },
  });
  const result = provider.compact({ sessionId: "thread", model: "mock", cwd: process.cwd(), signal: ctl.signal });
  return { notify, result, methods, ctl };
}

test("Codex requires completed compaction and a successful turn", async () => {
  for (const [completed, status, success] of [
    [true, "completed", true], [false, "completed", false], [true, "interrupted", false],
  ] as const) {
    const { notify, result, methods } = compactThread();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(methods, ["thread/resume", "thread/compact/start"]);
    const item = { type: "contextCompaction" };
    notify("item/started", { item });
    if (completed) notify("item/completed", { item });
    notify("turn/completed", { turn: { status } });
    assert.equal(!(await result).error, success);
  }
});

test("Codex retries Stop once the compaction turn ID arrives", async () => {
  const { notify, result, methods, ctl } = compactThread();
  await new Promise<void>((resolve) => setImmediate(resolve));
  ctl.abort();
  notify("turn/started", { turn: { id: "turn" } });
  assert.deepEqual(methods, ["thread/resume", "thread/compact/start", "turn/interrupt"]);
  notify("turn/completed", { turn: { status: "interrupted" } });
  assert.match((await result).error ?? "", /stopped/);
});

test("policyForMode: modes", () => {
  const cwd = "C:\\proj";
  const chat = policyForMode("chat", cwd);
  assert.equal(chat.sandbox, "read-only");
  assert.equal(chat.approvalPolicy, "never");
  assert.match(chat.promptPrefix, /any tools/);
  assert.equal(policyForMode("plan", cwd).promptPrefix, "");
  const edit = policyForMode("edit", cwd);
  assert.equal(edit.approvalPolicy, "untrusted");
  assert.equal(edit.sandbox, "workspace-write");
  const auto = policyForMode("auto", cwd);
  assert.equal(auto.approvalPolicy, "never");
  assert.deepEqual(auto.sandboxPolicy, { type: "workspaceWrite", writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false });
});

test("Codex: MCP elicitation is asked as an approval", async () => {
  const provider = new CodexProvider();
  const asked: string[] = [];
  let allow = true;
  const turn = {
    req: { agentLabel: "Haupt", approve: async (r: { detail: string }) => { asked.push(r.detail); return allow; } },
    text: "", items: new Map(), lastMcpCall: "delegate: delegate_start", done() {},
  };
  (provider as any).turns.set("t1", turn);
  const ask = (p: object) => (provider as any).onServerRequest("mcpServer/elicitation/request", { threadId: "t1", serverName: "delegate", ...p });
  const form = { mode: "form", message: "Tool ausführen?", requestedSchema: { type: "object", properties: {} } };

  assert.deepEqual(await ask(form), { action: "accept", content: {}, _meta: null });
  assert.deepEqual(asked, ["delegate: delegate_start – Tool ausführen?"]);
  allow = false;
  assert.equal((await ask(form)).action, "decline");
  // required fields, URL mode and unknown threads: decline without asking
  const before = asked.length;
  assert.equal((await ask({ ...form, requestedSchema: { type: "object", properties: { x: { type: "string" } }, required: ["x"] } })).action, "decline");
  assert.equal((await ask({ mode: "url", message: "", url: "https://x", elicitationId: "e" })).action, "decline");
  assert.equal((await ask({ ...form, threadId: "anderer" })).action, "decline");
  assert.equal(asked.length, before);
});

// Fake server: echoes requests as answers, sends a notification and a server request.
function setup() {
  const toServer = new PassThrough(), toClient = new PassThrough();
  const client = new JsonRpcClient(toServer, toClient);
  const received: any[] = [];
  toServer.on("data", (b) => {
    for (const line of String(b).split("\n").filter(Boolean)) {
      const m = JSON.parse(line);
      received.push(m);
      if (m.method === "echo") toClient.write(JSON.stringify({ id: m.id, result: m.params }) + "\n");
      if (m.method === "fail") toClient.write(JSON.stringify({ id: m.id, error: { code: 1, message: "kaputt" } }) + "\n");
    }
  });
  return { client, toClient, received };
}

test("JsonRpcClient: response, error, notification", async () => {
  const { client, toClient } = setup();
  assert.deepEqual(await client.request("echo", { a: 1 }), { a: 1 });
  await assert.rejects(client.request("fail"), /kaputt/);
  const got: string[] = [];
  client.onNotification = (m) => got.push(m);
  toClient.write("kein json\n" + JSON.stringify({ method: "ping" }) + "\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(got, ["ping"]);
});

test("JsonRpcClient: server request is answered, unknown ones rejected", async () => {
  const { client, toClient, received } = setup();
  client.onRequest = async (m) => { if (m !== "ok") throw new Error("nein"); return { decision: "accept" }; };
  toClient.write(JSON.stringify({ id: 7, method: "ok" }) + "\n" + JSON.stringify({ id: 8, method: "x" }) + "\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(received.find((m) => m.id === 7).result, { decision: "accept" });
  assert.equal(received.find((m) => m.id === 8).error.message, "nein");
});

test("JsonRpcClient: connection end rejects pending requests", async () => {
  const { client, toClient } = setup();
  const p = client.request("hang");
  toClient.end();
  await assert.rejects(p, /connection closed/);
});
