import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ChatController } from "../src/chat/controller";
import { formatTokens } from "../src/core/tokens";
import { ConversationStore } from "../src/context/store";
import { handleMessage } from "../src/providers/claude";
import type { CompactRequest, ModelInfo, Provider, TurnEvent, TurnRequest, TurnResult } from "../src/core/types";
import type { ChatEvent } from "../src/ui/protocol";

function setup(opts: { compact?: Provider["compact"]; autoCompact?: boolean } = {}) {
  const model: ModelInfo = { provider: "claude", id: "mock", label: "Mock" };
  const requests: TurnRequest[] = [];
  const compactCalls: CompactRequest[] = [];
  const claude: Provider = {
    id: "claude", checkAuth: async () => ({ ok: true, detail: "" }),
    listModels: async () => [model], dispose() {},
    runTurn: async (req): Promise<TurnResult> => {
      requests.push(req);
      req.onEvent({ type: "context", used: 40_000 });
      req.onEvent({ type: "context", window: 200_000 });
      if (opts.autoCompact) req.onEvent({ type: "compacted" });
      return { text: "Answer", sessionId: "s1", incomplete: false };
    },
    compact: opts.compact ?? (async (req) => {
      compactCalls.push(req);
      return { sessionId: "s1", before: 40_000, context: { used: 5_000 } };
    }),
  };
  const store = new ConversationStore();
  const events: ChatEvent[] = [];
  const chat = new ChatController({ post: (e) => events.push(e) }, {
    claude, codex: { ...claude, id: "codex", listModels: async () => [] },
  }, store, process.cwd());
  const lastContext = () => events.filter((e) => e.type === "context").at(-1) as Extract<ChatEvent, { type: "context" }> | undefined;
  const lastNotice = () => (events.filter((e) => e.type === "notice").at(-1) as { text: string } | undefined)?.text;
  return { model, requests, compactCalls, store, events, chat, lastContext, lastNotice };
}

test("context usage is reported live, kept with the session and restored on init", async (t) => {
  const { chat, model, store, lastContext, events } = setup();
  await chat.start();
  t.after(() => chat.dispose());
  chat.handle({ type: "send", text: "Hello", model, mode: "chat" });
  await setImmediate();
  assert.deepEqual(lastContext()?.context.usage.claude, { used: 40_000, window: 200_000 });
  assert.deepEqual(store.getSeen("claude")?.context, { used: 40_000, window: 200_000 });
  chat.show();
  const init = events.filter((e) => e.type === "init").at(-1) as Extract<ChatEvent, { type: "init" }>;
  assert.deepEqual(init.context.usage, { claude: { used: 40_000, window: 200_000 } });
});

test("/compact compacts the session, keeps it and reports the new size", async (t) => {
  const { chat, model, store, requests, compactCalls, lastContext, lastNotice } = setup();
  await chat.start();
  t.after(() => chat.dispose());
  chat.handle({ type: "send", text: "Hello", model, mode: "chat" });
  await setImmediate();

  chat.handle({ type: "compact", model, instructions: "keep the API decisions" });
  assert.equal(lastContext()?.context.compacting, "claude");
  assert.equal(chat.busy, true);
  await setImmediate();
  assert.equal(compactCalls[0].sessionId, "s1");
  assert.equal(compactCalls[0].instructions, "keep the API decisions");
  assert.equal(chat.busy, false);
  assert.equal(lastContext()?.context.compacting, undefined);
  assert.deepEqual(store.getSeen("claude")?.context, { used: 5_000, window: 200_000 });
  assert.match(lastNotice() ?? "", /compacted: 40k → 5k tokens/);

  // The next turn continues the compacted session instead of starting over.
  chat.handle({ type: "send", text: "Next", model, mode: "chat" });
  await setImmediate();
  assert.equal(requests[1].sessionId, "s1");
  assert.equal(requests[1].prompt, "Next");
});

test("/compact without a session does nothing but explain", async (t) => {
  const { chat, model, compactCalls, lastNotice } = setup();
  await chat.start();
  t.after(() => chat.dispose());
  chat.handle({ type: "compact", model });
  await setImmediate();
  assert.equal(compactCalls.length, 0);
  assert.match(lastNotice() ?? "", /no Claude session yet/);
});

test("a failed compaction keeps the session and its context", async (t) => {
  const { chat, model, store, lastNotice } = setup({ compact: async () => ({ error: "boom" }) });
  await chat.start();
  t.after(() => chat.dispose());
  chat.handle({ type: "send", text: "Hello", model, mode: "chat" });
  await setImmediate();
  chat.handle({ type: "compact", model });
  await setImmediate();
  assert.equal(store.getSeen("claude")?.sessionId, "s1");
  assert.deepEqual(store.getSeen("claude")?.context, { used: 40_000, window: 200_000 });
  assert.match(lastNotice() ?? "", /not compacted: boom/);
});

test("Claude: context comes from the main agent's usage and the result's window", () => {
  const events: TurnEvent[] = [];
  const req = { onEvent: (e: TurnEvent) => { events.push(e); } } as unknown as TurnRequest;
  const r: TurnResult = { text: "", incomplete: true };
  const state = { thinking: false, tasks: new Map<string, string>() };
  const assistant = (parent: string | null, input: number) => ({
    type: "assistant", parent_tool_use_id: parent, session_id: "s",
    message: { model: "claude-x", content: [], usage: { input_tokens: input, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 10 } },
  }) as unknown as SDKMessage;
  handleMessage(assistant("sub", 99_999), req, r, state); // subagent: ignored
  handleMessage(assistant(null, 5), req, r, state);
  handleMessage({
    type: "result", subtype: "success", is_error: false, result: "", session_id: "s",
    usage: { input_tokens: 5, output_tokens: 10 }, modelUsage: { "claude-x": { contextWindow: 200_000 } },
  } as unknown as SDKMessage, req, r, state);
  assert.deepEqual(events.filter((e) => e.type === "context"), [
    { type: "context", used: 1115 },
    { type: "context", used: 1115, window: 200_000 },
  ]);
});

test("automatic compaction keeps both sessions and clears the stale token count", async (t) => {
  const { chat, model, store, requests } = setup({ autoCompact: true });
  await chat.start();
  t.after(() => chat.dispose());
  store.add({ id: "previous", role: "assistant", provider: "codex", model: "mock", text: "Earlier", ts: 1 });
  store.markSeen("codex", "previous", "thread", { used: 123 });
  const other = store.getSeen("codex");
  chat.handle({ type: "send", text: "Hello", model, mode: "chat" });
  await setImmediate();
  assert.deepEqual(store.getSeen("codex"), other);
  assert.deepEqual(store.getSeen("claude")?.context, { window: 200_000 });
  chat.handle({ type: "send", text: "Continue", model, mode: "chat" });
  await setImmediate();
  assert.equal(requests[1].sessionId, "s1");
  assert.equal(requests[1].prompt, "Continue");
});

function seedSessions(store: ConversationStore, used = 179_990) {
  store.add({ id: "c", role: "assistant", provider: "claude", model: "mock", text: "Earlier", ts: 1 });
  store.markSeen("claude", "c", "session", { used, window: 200_000 });
  store.add({ id: "g", role: "assistant", provider: "codex", model: "gpt-test", text: "Recent GPT reply", ts: 2 });
  store.markSeen("codex", "g", "thread", { used: 100, window: 1000 });
}

test("the picker can compact only the inactive session using its own model", async (t) => {
  const { chat, model, store, compactCalls } = setup();
  await chat.start();
  t.after(() => chat.dispose());
  seedSessions(store);
  const other = store.getSeen("claude");
  chat.handle({ type: "compact", model, target: "codex" });
  await setImmediate();
  assert.deepEqual(compactCalls.map(c => [c.model, c.sessionId]), [["gpt-test", "thread"]]);
  assert.deepEqual(store.getSeen("claude"), other);
  assert.equal(store.getSeen("codex")?.lastMessageId, "g");
});

test("compact all reports partial success and retains the failed session", async (t) => {
  const { chat, model, store, lastNotice } = setup({ compact: async req => {
    if (req.sessionId === "session") throw new Error("offline");
    return { context: { used: 30 } };
  } });
  await chat.start();
  t.after(() => chat.dispose());
  seedSessions(store);
  const other = store.getSeen("claude");
  chat.handle({ type: "compact", model, target: "all" });
  await setImmediate();
  assert.match(lastNotice()!, /Claude.*offline.*GPT context compacted/);
  assert.deepEqual(store.getSeen("claude"), other);
  assert.equal(store.getSeen("codex")?.context?.used, 30);
  assert.equal(chat.busy, false);
});

test("Stop cancels compact all before the second provider starts", async (t) => {
  const { chat, model, store, compactCalls, lastNotice } = setup();
  await chat.start();
  t.after(() => chat.dispose());
  seedSessions(store);
  chat.handle({ type: "compact", model, target: "all" });
  chat.handle({ type: "stop" });
  await setImmediate();
  assert.equal(compactCalls.length, 1);
  assert.equal(compactCalls[0].signal.aborted, true);
  assert.match(lastNotice()!, /stopped/);
  assert.equal(chat.busy, false);
});

test("projected handoff usage triggers compaction, then resumes with only missed history", async (t) => {
  const { chat, model, store, compactCalls, requests } = setup();
  await chat.start();
  t.after(() => chat.dispose());
  seedSessions(store);
  chat.handle({ type: "send", text: "Continue", model, mode: "chat" });
  await setImmediate();
  assert.equal(compactCalls[0].sessionId, "session");
  assert.equal(requests[0].sessionId, "s1");
  assert.match(requests[0].prompt, /Recent GPT reply/);
  assert.doesNotMatch(requests[0].prompt, /Earlier/);
  assert.equal(compactCalls.length, 1);
});

test("small handoffs leave the receiving session alone", async (t) => {
  const { chat, model, store, compactCalls, requests } = setup();
  await chat.start();
  t.after(() => chat.dispose());
  seedSessions(store, 100);
  chat.handle({ type: "send", text: "Continue", model, mode: "chat" });
  await setImmediate();
  assert.equal(compactCalls.length, 0);
  assert.equal(requests[0].sessionId, "session");
});

test("failed handoff compaction restores the draft without changing history", async (t) => {
  const { chat, model, store, requests, events } = setup({ compact: async () => ({ error: "offline" }) });
  await chat.start();
  t.after(() => chat.dispose());
  seedSessions(store);
  chat.handle({ type: "send", text: "Continue", model, mode: "chat" });
  await setImmediate();
  assert.equal(requests.length, 0);
  assert.equal(store.all().length, 2);
  assert.equal(store.getSeen("claude")?.sessionId, "session");
  assert.deepEqual(events.find(e => e.type === "restoreDraft"), { type: "restoreDraft", text: "Continue" });
  assert.equal(chat.busy, false);
});

test("formatTokens", () => {
  assert.equal(formatTokens(837), "837");
  assert.equal(formatTokens(1500), "1.5k");
  assert.equal(formatTokens(45_230), "45k");
  assert.equal(formatTokens(1_000_000), "1M");
});
