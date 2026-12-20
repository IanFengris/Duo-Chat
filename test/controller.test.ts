import { setImmediate } from "node:timers/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ChatController } from "../src/chat/controller";
import { ProjectChats } from "../src/chat/projectChats";
import { ConversationStore } from "../src/context/store";
import type { ModelInfo, Provider, TurnRequest, TurnResult } from "../src/core/types";
import type { ChatEvent, ExtToWebview } from "../src/ui/protocol";

test("after automatic compaction Codex keeps history available for resume failure", async (t) => {
  const model: ModelInfo = { provider: "codex", id: "mock", label: "Mock" };
  const requests: TurnRequest[] = [];
  const provider: Provider = {
    id: "codex", checkAuth: async () => ({ ok: true, detail: "" }),
    listModels: async () => [model], dispose() {},
    runTurn: async (req) => {
      requests.push(req);
      if (requests.length === 1) req.onEvent({ type: "compacted" });
      return { text: "Antwort", sessionId: "session", incomplete: false };
    },
  };
  const chat = new ChatController({ post() {} }, { codex: provider, claude: {
    ...provider, id: "claude", listModels: async () => [],
  } }, new ConversationStore(), process.cwd());
  await chat.start();
  t.after(() => chat.dispose());
  chat.handle({ type: "send", text: "Erste Nachricht", model, mode: "chat" });
  await setImmediate();
  chat.handle({ type: "send", text: "Weiter", model, mode: "chat" });
  await setImmediate();
  assert.equal(requests[1].sessionId, "session");
  assert.equal(requests[1].prompt, "Weiter");
  assert.match(requests[1].fallbackPrompt ?? "", /Erste Nachricht/);
  assert.match(requests[1].fallbackPrompt ?? "", /Antwort/);
});

test("mode switch stops subtasks", async (t) => {
  const model: ModelInfo = { provider: "codex", id: "mock", label: "Mock" };
  const turns: { req: TurnRequest; finish(result: TurnResult): void }[] = [];
  const codex: Provider = {
    id: "codex",
    checkAuth: async () => ({ ok: true, detail: "" }),
    listModels: async () => [model],
    runTurn: (req) => new Promise((finish) => turns.push({ req, finish })),
    dispose() {},
  };
  const store = new ConversationStore();
  const messages: ChatEvent[] = [];
  const chat = new ChatController({ post: (msg) => messages.push(msg) }, { codex, claude: {
    ...codex, id: "claude", listModels: async () => [],
  } }, store, process.cwd());
  await chat.start();
  t.after(() => chat.dispose());

  chat.handle({ type: "send", text: "Delegieren", model, mode: "edit" });
  const main = turns[0];
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(main.req.delegateMcpUrl!)));
    const request = { name: "delegate_start", arguments: {
      model: model.id, task: "Unterauftrag", context: "", expected: "Antwort",
    } };
    const started = await client.callTool(request);
    assert.equal(started.isError, false);
    const sub = turns[1];
    main.finish({ text: "Delegiert", incomplete: false });
    await setImmediate();

    chat.handle({ type: "setMode", mode: "chat" });
    assert.equal(sub.req.signal.aborted, true);
    assert.equal((await client.callTool(request)).isError, true);

    sub.finish({ text: "Verspätetes Jobergebnis", incomplete: false });
    await setImmediate();
    const jobs = messages.filter((msg) => msg.type === "jobs").at(-1)?.jobs;
    assert.equal(jobs?.[0].status, "cancelled");
  } finally {
    await client.close();
  }
});

test("project chats adopt the existing history and stay separate in parallel", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "duo-chat-tabs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const saved = new ConversationStore(join(root, "chat.json"));
  saved.add({ id: "original", text: "Alte Projektfrage", role: "user", provider: "codex", model: "mock", ts: 1 });
  saved.markSeen("codex", "original", "legacy-session");

  const model: ModelInfo = { provider: "codex", id: "mock", label: "Mock" };
  const turns: { req: TurnRequest; finish(result: TurnResult): void }[] = [];
  const codex: Provider = {
    id: "codex", checkAuth: async () => ({ ok: true, detail: "" }),
    listModels: async () => [model], dispose() {},
    runTurn: (req) => new Promise((finish) => turns.push({ req, finish })),
  };
  const providers = { codex, claude: { ...codex, id: "claude" as const, listModels: async () => [] } };
  const received: ExtToWebview[] = [];
  const ui = { post: (msg: ExtToWebview) => received.push(msg) };
  const tabs = () => received.filter((msg) => msg.type === "chats").at(-1)!;
  const snapshot = () => received.flatMap((msg) => msg.type === "chat" && msg.event.type === "init" ? [msg.event] : []).at(-1)!;
  const started = (id: string) => received.some((msg) => msg.type === "chat" && msg.id === id && msg.event.type === "models");
  const waitForModels = async (id: string) => {
    for (let i = 0; i < 50 && !started(id); i++) await setImmediate();
    assert.ok(started(id));
  };
  const chats = new ProjectChats(ui, providers, process.cwd(), root);
  t.after(() => chats.dispose());
  chats.handle({ type: "ready" });
  const first = tabs().activeId;
  assert.equal(tabs().tabs[0].title, "Alte Projektfrage");
  assert.deepEqual(snapshot().messages.map((m) => m.text), ["Alte Projektfrage"]);
  await waitForModels(first);

  chats.handle({ type: "chat", id: first, command: { type: "send", text: "Neue Frage im ersten Chat", model, mode: "edit" } });
  assert.equal(turns[0].req.sessionId, "legacy-session");
  chats.handle({ type: "newChat" });
  const second = tabs().activeId;
  assert.notEqual(first, second);
  assert.equal(tabs().tabs[0].busy, true);
  assert.deepEqual(snapshot().messages, []);
  await waitForModels(second);

  chats.handle({ type: "chat", id: second, command: { type: "send", text: "Zweite Projektfrage", model, mode: "edit" } });
  assert.equal(turns[1].req.sessionId, undefined);
  assert.equal(turns[1].req.prompt, "Zweite Projektfrage");
  assert.notEqual(turns[0].req.delegateMcpUrl, turns[1].req.delegateMcpUrl);
  const before = received.length;
  turns[0].req.onEvent({ type: "text", delta: "Antwort im Hintergrund" });
  assert.deepEqual(received.slice(before), []);
  const approval = turns[0].req.approve({ agent: "Mock", kind: "edit", detail: "Beispiel" });
  assert.equal(tabs().tabs[0].needsApproval, true);
  chats.handle({ type: "selectChat", id: first });
  assert.equal(snapshot().busy, true);
  assert.equal(snapshot().messages.at(-1)?.text, "Antwort im Hintergrund");
  const [pending] = snapshot().approvals;
  chats.handle({ type: "chat", id: first, command: { type: "approve", id: pending.id, allow: true } });
  assert.equal(await approval, true);
  assert.equal(tabs().tabs[0].needsApproval, false);

  turns[0].finish({ text: "Erste Antwort", sessionId: "first-session", incomplete: false });
  turns[1].finish({ text: "Zweite Antwort", sessionId: "second-session", incomplete: false });
  await setImmediate();
  chats.handle({ type: "selectChat", id: second });
  assert.deepEqual(snapshot().messages.map((m) => m.text), ["Zweite Projektfrage", "Zweite Antwort"]);
  chats.dispose();

  const reopened = new ProjectChats(ui, providers, process.cwd(), root);
  t.after(() => reopened.dispose());
  reopened.handle({ type: "ready" });
  assert.equal(tabs().activeId, second);
  assert.equal(tabs().tabs.length, 2);
  assert.deepEqual(snapshot().messages.map((m) => m.text), ["Zweite Projektfrage", "Zweite Antwort"]);
  reopened.handle({ type: "selectChat", id: first });
  assert.deepEqual(snapshot().messages.map((m) => m.text), ["Alte Projektfrage", "Neue Frage im ersten Chat", "Erste Antwort"]);
});
