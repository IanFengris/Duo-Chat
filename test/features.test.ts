import { setImmediate } from "node:timers/promises";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatController } from "../src/chat/controller";
import { ProjectChats } from "../src/chat/projectChats";
import { ConversationStore } from "../src/context/store";
import type { ModelInfo, Provider, TurnEvent, TurnRequest, TurnResult } from "../src/core/types";
import { buildOptions, claudeLimits, handleMessage } from "../src/providers/claude";
import { CodexProvider, codexLimits, windowLabel } from "../src/providers/codex";
import type { ChatEvent, ExtToWebview } from "../src/ui/protocol";
import { exactPath, findPaths } from "../src/ui/webview/markdown";

// ---- clickable file paths ----

test("findPaths: file names, folders, drives, line numbers", () => {
  const paths = (s: string) => findPaths(s).map((m) => m.line ? `${m.path}:${m.line}` : m.path);
  assert.deepEqual(paths("See src/providers/codex.ts:42 and gedicht.txt."), ["src/providers/codex.ts:42", "gedicht.txt"]);
  assert.deepEqual(paths("Open C:\\Users\\me\\proj\\a.ts or ./b.json"), ["C:\\Users\\me\\proj\\a.ts", "./b.json"]);
  assert.deepEqual(paths("version 1.2.3, z.B and https://example.com/x.html"), []);
  assert.deepEqual(exactPath("src/ui/main.ts#L7"), { path: "src/ui/main.ts", line: 7 });
  assert.deepEqual(exactPath("./gedicht.txt"), { path: "./gedicht.txt", line: undefined });
  assert.equal(exactPath("npm run build"), undefined);
  assert.equal(exactPath("https://x.de/a.ts"), undefined);
  assert.equal(exactPath("javascript:alert(1).js"), undefined);
});

// ---- plan limits ----

test("plan limits: Codex and Claude windows", () => {
  assert.equal(windowLabel(300), "5h");
  assert.equal(windowLabel(10080), "Weekly");
  const codex = codexLimits({
    limitId: "codex", limitName: null,
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: null },
  }, { codex: undefined });
  assert.deepEqual(codex, [
    { label: "5h", usedPercent: 12, resetsAt: 1_800_000_000_000 },
    { label: "Weekly", usedPercent: 40, resetsAt: undefined },
  ]);
  const claude = claudeLimits({
    five_hour: { utilization: 30, utilization_precise: 30.5, resets_at: "2030-01-01T00:00:00Z" },
    seven_day: { utilization: null, resets_at: null },
    model_scoped: [{ display_name: "Opus", utilization: 80, resets_at: null }],
  });
  assert.deepEqual(claude, [
    { label: "5h", usedPercent: 30.5, resetsAt: Date.parse("2030-01-01T00:00:00Z") },
    { label: "Weekly Opus", usedPercent: 80, resetsAt: undefined },
  ]);
});

test("plan limits: refreshed every 30 s while the view is visible, quietly, keeping values on errors", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let calls = 0;
  let fail = false;
  const codex: Provider = {
    id: "codex", checkAuth: async () => ({ ok: true, detail: "" }), listModels: async () => [], dispose() {},
    runTurn: async () => ({ text: "", incomplete: false }),
    readLimits: async () => {
      calls++;
      if (fail) throw new Error("offline");
      return { windows: [{ label: "5h", usedPercent: calls }] };
    },
  };
  const received: ExtToWebview[] = [];
  const chats = new ProjectChats({ post: (m) => received.push(m) }, { codex, claude: { ...codex, id: "claude", readLimits: undefined } }, process.cwd());
  t.after(() => chats.dispose());
  const limitMsgs = () => received.filter((m): m is Extract<ExtToWebview, { type: "limits" }> => m.type === "limits");
  const flush = async () => { for (let i = 0; i < 5; i++) await setImmediate(); };

  await chats.refreshLimits();
  chats.setVisible(true);
  assert.equal(calls, 1);
  t.mock.timers.tick(30_000);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(limitMsgs().at(-1)?.limits.codex?.windows, [{ label: "5h", usedPercent: 2 }]);
  assert.ok(!limitMsgs().slice(-2).some((m) => m.loading), "background refresh shows no spinner");

  fail = true;
  t.mock.timers.tick(30_000);
  await flush();
  assert.equal(calls, 3);
  assert.deepEqual(limitMsgs().at(-1)?.limits.codex?.windows, [{ label: "5h", usedPercent: 2 }], "last good values stay");

  chats.setVisible(false);
  t.mock.timers.tick(90_000);
  await flush();
  assert.equal(calls, 3, "no polling while hidden");
});

// ---- effort & thinking ----

const baseReq = (events: TurnEvent[] = [], extra: Partial<TurnRequest> = {}): TurnRequest => ({
  prompt: "p", model: "m", mode: "plan", cwd: process.cwd(), agentLabel: "Test",
  approve: async () => false, signal: new AbortController().signal, onEvent: (e) => events.push(e), ...extra,
});

test("Claude: effort and thinking summaries only when the model supports them", () => {
  const model: ModelInfo = { provider: "claude", id: "m", label: "M", efforts: ["low", "high"], adaptiveThinking: true };
  const opts = buildOptions(baseReq([], { effort: "high" }), new AbortController(), model);
  assert.equal(opts.effort, "high");
  assert.deepEqual(opts.thinking, { type: "adaptive", display: "summarized" });
  const plain = buildOptions(baseReq([], { effort: "max" }), new AbortController(), { ...model, adaptiveThinking: false });
  assert.equal(plain.effort, undefined);
  assert.equal(plain.thinking, undefined);
});

test("Claude: thinking, text parts and subagent tasks become events", () => {
  const events: TurnEvent[] = [];
  const req = baseReq(events);
  const r: TurnResult = { text: "", incomplete: true };
  const state = { thinking: false, tasks: new Map<string, string>() };
  const send = (m: object) => handleMessage(m as never, req, r, state);
  const stream = (event: object, parent: string | null = null) => send({ type: "stream_event", event, parent_tool_use_id: parent });
  stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
  stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Plan" } });
  stream({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
  stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "First" } });
  stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hidden" } }, "tool-1");
  stream({ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } });
  stream({ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Second" } });
  send({ type: "system", subtype: "task_started", task_id: "t1", description: "Review code", subagent_type: "Explore", task_type: "local_agent" });
  send({ type: "system", subtype: "task_progress", task_id: "t1", description: "Review code", usage: {}, summary: "Reading files" });
  send({ type: "system", subtype: "task_notification", task_id: "t1", status: "completed", output_file: "", summary: "All good" });
  send({ type: "system", subtype: "task_started", task_id: "shell", description: "npm test", task_type: "local_bash" });

  assert.equal(r.text, "First\n\nSecond");
  assert.deepEqual(events.filter((e) => e.type === "thinking" || e.type === "thinkingStarted"), [
    { type: "thinkingStarted" }, { type: "thinking", delta: "Plan" },
  ]);
  const tasks = events.flatMap((e) => e.type === "task" ? [e.task] : []);
  assert.deepEqual(tasks.map((t) => [t.id, t.status, t.detail]), [
    ["t1", "running", undefined], ["t1", "running", "Reading files"], ["t1", "done", "All good"],
  ]);
  assert.equal(tasks[0].description, "Explore: Review code");
});

test("Codex: effort and reasoning summaries are requested, reasoning and subagents become events", async () => {
  const provider = new CodexProvider();
  const events: TurnEvent[] = [];
  let turnParams: any;
  Object.assign(provider, {
    async rpc(method: string, params: any) {
      if (method === "thread/start") return { thread: { id: "th" } };
      if (method === "turn/start") { turnParams = params; return { turn: { id: "tu" } }; }
      return {};
    },
  });
  const done = provider.runTurn(baseReq(events, { effort: "high" }));
  await setImmediate();
  assert.equal(turnParams.effort, "high");
  assert.equal(turnParams.summary, "auto");
  const notify = (method: string, p: object) => (provider as any).onNotification(method, { threadId: "th", ...p });
  notify("item/started", { item: { type: "reasoning", id: "r1" } });
  notify("item/reasoning/summaryTextDelta", { itemId: "r1", delta: "Check" });
  notify("item/reasoning/summaryPartAdded", { itemId: "r1" });
  notify("item/reasoning/summaryTextDelta", { itemId: "r1", delta: "Then" });
  notify("item/agentMessage/delta", { itemId: "a1", delta: "One" });
  notify("item/started", { item: { type: "collabAgentToolCall", id: "c1", tool: "spawnAgent", receiverThreadIds: ["sub"], prompt: "Write tests\nmore", agentsStates: {} } });
  notify("item/completed", { item: { type: "collabAgentToolCall", id: "c2", tool: "wait", receiverThreadIds: ["sub"], agentsStates: { sub: { status: "completed", message: "3 tests" } } } });
  notify("item/agentMessage/delta", { itemId: "a2", delta: "Two" });
  notify("turn/completed", { turn: { status: "completed" } });
  const result = await done;

  assert.equal(result.text, "One\n\nTwo");
  assert.deepEqual(events.filter((e) => e.type === "thinking").map((e) => (e as { delta: string }).delta), ["Check", "\n\n", "Then"]);
  const tasks = events.flatMap((e) => e.type === "task" ? [e.task] : []);
  assert.deepEqual(tasks, [
    { id: "sub", description: "Write tests", status: "running", detail: undefined },
    { id: "sub", description: "Write tests", status: "done", detail: "3 tests" },
  ]);
});

// ---- controller: thinking, activity, approvals in order, provider subagents ----

test("controller: thinking is saved, approvals point to the streaming answer, provider subagents are listed", async (t) => {
  const model: ModelInfo = { provider: "claude", id: "m", label: "M", efforts: ["low", "high"] };
  let req!: TurnRequest;
  let finish!: (r: TurnResult) => void;
  const claude: Provider = {
    id: "claude", checkAuth: async () => ({ ok: true, detail: "" }), listModels: async () => [model], dispose() {},
    runTurn: (r) => { req = r; return new Promise((f) => (finish = f)); },
  };
  const store = new ConversationStore();
  const events: ChatEvent[] = [];
  const chat = new ChatController({ post: (e) => events.push(e) }, { claude, codex: { ...claude, id: "codex", listModels: async () => [] } }, store, process.cwd());
  await chat.start();
  t.after(() => chat.dispose());

  chat.handle({ type: "send", text: "Hi", model, effort: "high", mode: "edit" });
  assert.equal(req.effort, "high");
  const reply = store.all()[1];
  req.onEvent({ type: "thinkingStarted" });
  req.onEvent({ type: "thinking", delta: "Considering" });
  req.onEvent({ type: "text", delta: "Before" });
  req.onEvent({ type: "task", task: { id: "t1", description: "Explore", status: "running" } });
  const approval = req.approve({ agent: "Main agent", kind: "edit", detail: "a.ts" });
  const request = events.find((e) => e.type === "approvalRequest");
  assert.equal(request?.type === "approvalRequest" && request.messageId, reply.id);
  chat.handle({ type: "approve", id: (request as { id: string }).id, allow: true });
  assert.equal(await approval, true);
  finish({ text: "Before after", incomplete: false, sessionId: "s" });
  await setImmediate();

  assert.equal(store.all()[1].thinking, "Considering");
  assert.equal(store.all()[1].effort, "high");
  const activity = events.flatMap((e) => e.type === "activity" ? [e.text] : []);
  assert.deepEqual(activity, ["Working…", "Thinking…", "", "Waiting for your approval…", "Working…", ""]);
  const jobs = events.filter((e) => e.type === "jobs").at(-1);
  assert.deepEqual(jobs?.type === "jobs" && jobs.jobs.map((j) => [j.source, j.task, j.status]), [["provider", "Explore", "done"]]);
});

// ---- project chats: prefs, delete, paths, limits ----

test("project chats: remember model, effort and mode per chat; delete chats; check paths; load limits", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "duo-chat-features-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "gedicht.txt"), "poem");
  const model: ModelInfo = { provider: "codex", id: "gpt", label: "GPT", efforts: ["low", "high"] };
  let limitCalls = 0;
  const codex: Provider = {
    id: "codex", checkAuth: async () => ({ ok: true, detail: "" }), listModels: async () => [model], dispose() {},
    runTurn: async () => ({ text: "ok", incomplete: false }),
    readLimits: async () => { limitCalls++; return { windows: [{ label: "5h", usedPercent: 10 }] }; },
  };
  const providers = { codex, claude: { ...codex, id: "claude" as const, readLimits: undefined, listModels: async () => [] } };
  const received: ExtToWebview[] = [];
  const ui = { post: (msg: ExtToWebview) => received.push(msg) };
  const tabs = () => received.filter((m) => m.type === "chats").at(-1) as Extract<ExtToWebview, { type: "chats" }>;
  const init = () => received.flatMap((m) => m.type === "chat" && m.event.type === "init" ? [m.event] : []).at(-1)!;

  const chats = new ProjectChats(ui, providers, root, root);
  t.after(() => chats.dispose());
  chats.handle({ type: "ready" });
  await setImmediate();
  const first = tabs().activeId;
  chats.handle({ type: "savePrefs", id: first, prefs: { model: { provider: "codex", id: "gpt" }, mode: "plan" } });
  chats.handle({ type: "savePrefs", id: first, prefs: { efforts: { "codex|gpt": "high" } } });
  chats.handle({ type: "newChat" });
  const second = tabs().activeId;
  assert.deepEqual(tabs().tabs.find((c) => c.id === second)?.prefs.mode, "plan"); // new chat starts with the current settings
  chats.handle({ type: "savePrefs", id: second, prefs: { mode: "auto" } });

  // limits
  await chats.refreshLimits();
  const limits = received.filter((m) => m.type === "limits").at(-1);
  assert.deepEqual(limits?.type === "limits" && limits.limits.codex?.windows, [{ label: "5h", usedPercent: 10 }]);
  assert.ok(limitCalls >= 1);

  // paths
  chats.handle({ type: "checkPaths", paths: ["gedicht.txt", "./gedicht.txt", "missing.ts", "../outside.txt"] });
  const paths = received.filter((m) => m.type === "paths").at(-1);
  assert.deepEqual(paths?.type === "paths" && [paths.existing, paths.missing],
    [["gedicht.txt", "./gedicht.txt"], ["missing.ts", "../outside.txt"]]);
  chats.dispose();

  // reopen: prefs and mode are restored
  const mark = received.length;
  const reopened = new ProjectChats(ui, providers, root, root);
  t.after(() => reopened.dispose());
  reopened.handle({ type: "ready" });
  assert.equal(tabs().activeId, second);
  assert.equal(init().mode, "auto");
  reopened.handle({ type: "selectChat", id: first });
  assert.equal(init().mode, "plan");
  assert.deepEqual(tabs().tabs.find((c) => c.id === first)?.prefs, {
    model: { provider: "codex", id: "gpt" }, mode: "plan", efforts: { "codex|gpt": "high" },
  });

  // delete the active chat: the neighbor becomes active, the file is gone
  for (let i = 0; i < 50 && !received.slice(mark).some((m) => m.type === "chat" && m.id === first && m.event.type === "models"); i++) await setImmediate();
  reopened.handle({ type: "chat", id: first, command: { type: "send", text: "Hello", model, mode: "plan" } });
  await setImmediate();
  const file = join(root, `chat-${first}.json`);
  const legacy = join(root, "chat.json");
  assert.ok(existsSync(file) || existsSync(legacy));
  reopened.handle({ type: "deleteChat", id: first });
  assert.ok(!tabs().tabs.some((c) => c.id === first));
  assert.equal(tabs().activeId, second);
  assert.ok(!existsSync(file) && (first !== "legacy" || !existsSync(legacy)));

  // deleting the last chat leaves one fresh chat
  reopened.handle({ type: "deleteChat", id: second });
  assert.equal(tabs().tabs.length, 1);
  assert.notEqual(tabs().activeId, second);
});
