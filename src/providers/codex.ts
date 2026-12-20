// GPT provider via the local Codex app server (JSON-RPC over stdio).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type {
  AuthStatus, CompactRequest, CompactResult, Mode, ModelInfo, PlanLimits, Provider, ProviderTask, TurnRequest, TurnResult, UsageWindow,
} from "../core/types";
import { JsonRpcClient } from "./jsonrpc";

// ---- narrow protocol types (excerpt from the generated Codex schema) ----
type Approval = "untrusted" | "on-request" | "never";
type SandboxMode = "read-only" | "workspace-write";
type SandboxPolicy =
  | { type: "readOnly"; networkAccess: boolean }
  | { type: "workspaceWrite"; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean };
interface CollabAgentState { status: string; message: string | null }
interface ThreadItem {
  type: string; id: string; command?: string; changes?: { path: string }[]; server?: string; tool?: string;
  receiverThreadIds?: string[]; prompt?: string | null; model?: string | null;
  agentsStates?: Record<string, CollabAgentState | undefined>;
}
interface CodexModel {
  model: string; displayName: string; hidden: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[]; defaultReasoningEffort?: string;
}
interface RateLimitWindow { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null }
interface RateLimitSnapshot { limitId: string | null; limitName: string | null; primary: RateLimitWindow | null; secondary: RateLimitWindow | null }

export interface ModePolicy {
  approvalPolicy: Approval;
  sandbox: SandboxMode;
  sandboxPolicy: SandboxPolicy;
  /** Prepended to the prompt */
  promptPrefix: string;
}

const NO_TOOLS_HINT = "Do not use any tools (no commands, no file access); answer with text only.\n\n";

/** Pure mapping mode -> Codex sandbox/approval. */
export function policyForMode(mode: Mode, cwd: string): ModePolicy {
  const readOnly: SandboxPolicy = { type: "readOnly", networkAccess: false };
  const write: SandboxPolicy = {
    type: "workspaceWrite", writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
  };
  switch (mode) {
    case "chat": return { approvalPolicy: "never", sandbox: "read-only", sandboxPolicy: readOnly, promptPrefix: NO_TOOLS_HINT };
    case "plan": return { approvalPolicy: "never", sandbox: "read-only", sandboxPolicy: readOnly, promptPrefix: "" };
    case "edit": return { approvalPolicy: "untrusted", sandbox: "workspace-write", sandboxPolicy: write, promptPrefix: "" };
    case "auto": return { approvalPolicy: "never", sandbox: "workspace-write", sandboxPolicy: write, promptPrefix: "" };
  }
}

/** "5h" / "Weekly" / "30 min" for a window length in minutes. */
export function windowLabel(mins: number | null | undefined): string {
  if (!mins) return "Limit";
  if (mins === 10080) return "Weekly";
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins} min`;
}

/** Converts Codex rate-limit snapshots into display windows. */
export function codexLimits(main: RateLimitSnapshot | null | undefined, byId?: Record<string, RateLimitSnapshot | undefined> | null): UsageWindow[] {
  const out: UsageWindow[] = [];
  const add = (snap: RateLimitSnapshot, prefix: string) => {
    for (const w of [snap.primary, snap.secondary]) {
      if (!w) continue;
      out.push({
        label: prefix + windowLabel(w.windowDurationMins),
        usedPercent: w.usedPercent,
        // Codex reports seconds; tolerate milliseconds too
        resetsAt: w.resetsAt == null ? undefined : w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt,
      });
    }
  };
  if (main) add(main, "");
  for (const [id, snap] of Object.entries(byId ?? {})) {
    if (!snap || id === main?.limitId || (main?.limitId == null && id === "codex")) continue;
    add(snap, `${snap.limitName ?? id} · `);
  }
  return out;
}

// ---- process ----
/** Start command: prefers the native codex.exe, then codex.js via Node, else `codex` on PATH. */
function codexCommand(): { cmd: string; args: string[]; shell: boolean } {
  const packed = path.resolve(__dirname, "..", "bin", "codex", "bin", "codex.exe"); // from scripts/copy-bin.mjs
  if (existsSync(packed)) return { cmd: packed, args: ["app-server"], shell: false };
  const roots = [process.cwd(), path.resolve(__dirname, ".."), path.resolve(__dirname, "../..")];
  for (const root of roots) {
    const pkg = path.join(root, "node_modules", "@openai");
    const exe = path.join(pkg, "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
    if (process.platform === "win32" && process.arch === "x64" && existsSync(exe)) return { cmd: exe, args: ["app-server"], shell: false };
    const js = path.join(pkg, "codex", "bin", "codex.js");
    if (existsSync(js)) return { cmd: process.execPath, args: [js, "app-server"], shell: false };
  }
  return { cmd: "codex", args: ["app-server"], shell: process.platform === "win32" };
}

function killTree(proc: ChildProcess): void {
  if (!proc.pid || proc.exitCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  else proc.kill();
}

interface Connection { proc: ChildProcess; rpc: JsonRpcClient }

// ---- turn state ----
interface ActiveTurn {
  req: TurnRequest;
  text: string;
  turnId?: string;
  interruptSent?: boolean;
  items: Map<string, string>; // itemId -> approval detail
  /** Last started MCP tool call ("server: tool"), as context for elicitation approvals */
  lastMcpCall?: string;
  /** Agent message item that is currently streaming */
  messageItem?: string;
  /** Reasoning summary already has text (separate further parts with a blank line) */
  thinkingText: boolean;
  /** Codex subagent thread id -> task description */
  agents: Map<string, string>;
  done: (r: Partial<TurnResult>) => void;
}

type ElicitationResponse = { action: "accept" | "decline" | "cancel"; content: unknown; _meta: null };
const DECLINE: ElicitationResponse = { action: "decline", content: null, _meta: null };

/** true if a form has required fields we cannot fill in (we only offer yes/no). */
export function needsFormInput(schema: unknown): boolean {
  const req = (schema as { required?: unknown } | null)?.required;
  return Array.isArray(req) && req.length > 0;
}

const AGENT_STATUS: Record<string, ProviderTask["status"]> = {
  pendingInit: "running", running: "running", completed: "done",
  errored: "failed", notFound: "failed", interrupted: "cancelled", shutdown: "done",
};

export class CodexProvider implements Provider {
  readonly id = "codex" as const;
  private conn?: Promise<Connection>;
  private models?: ModelInfo[];
  private turns = new Map<string, ActiveTurn>(); // threadId -> turn

  // -- connection --
  private connect(): Promise<Connection> {
    this.conn ??= this.start().catch((e) => { this.conn = undefined; throw e; });
    return this.conn;
  }

  private async start(): Promise<Connection> {
    const { cmd, args, shell } = codexCommand();
    const proc = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"], shell, windowsHide: true });
    const rpc = new JsonRpcClient(proc.stdin!, proc.stdout!);
    rpc.onNotification = (m, p) => this.onNotification(m, p);
    rpc.onRequest = (m, p) => this.onServerRequest(m, p);
    const onEnd = (err: Error) => {
      rpc.rejectAll(err);
      this.conn = undefined; // next call starts a new process
      this.failAllTurns(err.message);
    };
    proc.on("exit", () => onEnd(new Error("Codex process exited")));
    proc.on("error", (e) => onEnd(e));
    await rpc.request("initialize", { clientInfo: { name: "duo-chat", title: "Duo Chat", version: "0.2.0" }, capabilities: null });
    rpc.notify("initialized");
    return { proc, rpc };
  }

  private async rpc<T = any>(method: string, params?: unknown): Promise<T> {
    return (await this.connect()).rpc.request<T>(method, params);
  }

  dispose(): void {
    const conn = this.conn;
    this.conn = undefined;
    this.failAllTurns("disposed");
    void conn?.then((c) => killTree(c.proc), () => {});
  }

  // -- account, models & limits --
  async checkAuth(): Promise<AuthStatus> {
    try {
      const res = await this.rpc("account/read", { refreshToken: false });
      const a = res.account;
      if (a?.type === "chatgpt") return { ok: true, detail: `ChatGPT subscription (${a.planType}${a.email ? `, ${a.email}` : ""})` };
      if (a) return { ok: false, detail: `Signed in via "${a.type}", not a ChatGPT subscription – billing unclear` };
      return { ok: false, detail: 'Codex not signed in – run "codex login" in a terminal' };
    } catch (e) {
      return { ok: false, detail: `Codex unreachable: ${(e as Error).message}` };
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    if (this.models) return this.models;
    const all: CodexModel[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: CodexModel[]; nextCursor: string | null } = await this.rpc("model/list", { cursor, limit: 100 });
      all.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    this.models = all.filter((m) => !m.hidden).map((m) => ({
      provider: "codex", id: m.model, label: m.displayName,
      efforts: m.supportedReasoningEfforts?.map((e) => e.reasoningEffort),
      defaultEffort: m.defaultReasoningEffort,
    }));
    return this.models;
  }

  async readLimits(): Promise<PlanLimits> {
    const res = await this.rpc("account/rateLimits/read", { excludeResetCreditDetails: true });
    const windows = codexLimits(res?.rateLimits, res?.rateLimitsByLimitId);
    return windows.length ? { windows } : { windows, note: "No usage data reported" };
  }

  // -- turn --
  async runTurn(req: TurnRequest): Promise<TurnResult> {
    try {
      req.signal.throwIfAborted();
      const { threadId, prompt } = await this.openThread(req);
      req.signal.throwIfAborted();
      return await this.driveTurn(threadId, { ...req, prompt });
    } catch (e) {
      return { text: "", incomplete: true, error: req.signal.aborted ? undefined : (e as Error).message };
    }
  }

  private async openThread(req: TurnRequest): Promise<{ threadId: string; prompt: string }> {
    const policy = policyForMode(req.mode, req.cwd);
    const params = {
      model: req.model, cwd: req.cwd, approvalPolicy: policy.approvalPolicy, sandbox: policy.sandbox,
      config: req.delegateMcpUrl ? { mcp_servers: { delegate: { url: req.delegateMcpUrl } } } : null,
    };
    if (req.sessionId) {
      try {
        const resumed = await this.rpc("thread/resume", { threadId: req.sessionId, ...params });
        return { threadId: resumed.thread.id, prompt: req.prompt };
      } catch (e) {
        if (req.fallbackPrompt === undefined) throw e;
      }
    }
    req.signal.throwIfAborted();
    const started = await this.rpc("thread/start", params);
    return { threadId: started.thread.id, prompt: req.fallbackPrompt ?? req.prompt };
  }

  /** Codex' own compaction: a short turn that replaces the thread's history with a summary. */
  async compact(req: CompactRequest): Promise<CompactResult> {
    let compacted = false;
    const turnReq: TurnRequest = {
      prompt: "", model: req.model, mode: "plan", cwd: req.cwd, agentLabel: "Compaction",
      approve: async () => false, signal: req.signal,
      onEvent: (e) => { if (e.type === "compacted") compacted = true; },
    };
    try {
      req.signal.throwIfAborted();
      const policy = policyForMode("plan", req.cwd);
      // Loads the thread into this app server (it may have been started by an earlier process).
      const resumed = await this.rpc("thread/resume", {
        threadId: req.sessionId, model: req.model, cwd: req.cwd, approvalPolicy: policy.approvalPolicy, sandbox: policy.sandbox, config: null,
      });
      const threadId: string = resumed.thread.id;
      req.signal.throwIfAborted();
      const r = await this.driveTurn(threadId, turnReq, () => this.rpc("thread/compact/start", { threadId }).then(() => ({})));
      if (r.error) return { sessionId: threadId, error: r.error };
      if (req.signal.aborted || r.incomplete) return { sessionId: threadId, error: "Compaction stopped." };
      if (!compacted) return { sessionId: threadId, error: "Codex did not compact the conversation." };
      // Codex does not report the new size; it shows up with the next message.
      return { sessionId: threadId, context: { used: undefined } };
    } catch (e) {
      return { error: req.signal.aborted ? "Compaction stopped." : (e as Error).message };
    }
  }

  private driveTurn(threadId: string, req: TurnRequest, start?: () => Promise<{ turn?: { id: string } }>): Promise<TurnResult> {
    const policy = policyForMode(req.mode, req.cwd);
    return new Promise<TurnResult>((resolve) => {
      const turn: ActiveTurn = { req, text: "", items: new Map(), thinkingText: false, agents: new Map(), done: () => {} };
      const finish = (r: Partial<TurnResult>) => {
        if (!this.turns.delete(threadId)) return;
        req.signal.removeEventListener("abort", onAbort);
        resolve({ text: turn.text, sessionId: threadId, incomplete: false, ...r });
      };
      const onAbort = () => { void this.interrupt(threadId, turn); };
      turn.done = finish;
      this.turns.set(threadId, turn);
      req.signal.addEventListener("abort", onAbort);

      (start ?? (() => this.rpc("turn/start", {
        threadId, model: req.model, cwd: req.cwd,
        approvalPolicy: policy.approvalPolicy, sandboxPolicy: policy.sandboxPolicy,
        ...(req.effort && { effort: req.effort }),
        summary: "auto",
        input: [{ type: "text", text: policy.promptPrefix + req.prompt, text_elements: [] }],
      })))().then((res) => {
        turn.turnId ??= res.turn?.id; // compaction: the id arrives with turn/started
        if (req.signal.aborted) onAbort();
      }, (e: Error) => finish({ incomplete: true, error: e.message }));
      if (req.signal.aborted) finish({ incomplete: true });
    });
  }

  private async interrupt(threadId: string, turn: ActiveTurn): Promise<void> {
    if (!turn.turnId || turn.interruptSent) return;
    turn.interruptSent = true;
    try { await this.rpc("turn/interrupt", { threadId, turnId: turn.turnId }); }
    catch { turn.done({ incomplete: true }); }
  }

  private failAllTurns(error: string): void {
    for (const t of [...this.turns.values()]) t.done({ incomplete: true, error });
  }

  // -- server messages --
  private onNotification(method: string, p: any): void {
    const turn: ActiveTurn | undefined = this.turns.get(p?.threadId);
    if (!turn) return;
    const emit = turn.req.onEvent;
    switch (method) {
      case "turn/started":
        turn.turnId ??= p.turn?.id;
        if (turn.req.signal.aborted) void this.interrupt(p.threadId, turn);
        break;
      case "item/agentMessage/delta":
        // Several agent messages in one turn (text, tool, more text): keep them apart.
        if (p.delta && turn.text && p.itemId !== turn.messageItem && !turn.text.endsWith("\n")) {
          turn.text += "\n\n";
          emit({ type: "text", delta: "\n\n" });
        }
        turn.messageItem = p.itemId;
        turn.text += p.delta;
        emit({ type: "text", delta: p.delta });
        break;
      case "item/reasoning/summaryPartAdded":
        if (turn.thinkingText) emit({ type: "thinking", delta: "\n\n" });
        break;
      case "item/reasoning/summaryTextDelta":
        turn.thinkingText = true;
        emit({ type: "thinking", delta: p.delta });
        break;
      case "item/started": this.onItem(turn, p.item, true); break;
      case "item/completed": this.onItem(turn, p.item, false); break;
      case "thread/compacted": emit({ type: "compacted" }); break;
      case "thread/tokenUsage/updated": {
        // shortcut: only the last model call, not the turn total
        const u = p.tokenUsage.last;
        emit({ type: "usage", inputTokens: u.inputTokens, outputTokens: u.outputTokens });
        // The last call read the whole context and wrote its answer into it.
        emit({ type: "context", used: u.totalTokens, window: p.tokenUsage.modelContextWindow ?? undefined });
        break;
      }
      case "turn/completed": this.onTurnCompleted(turn, p.turn); break;
    }
  }

  private onItem(turn: ActiveTurn, item: ThreadItem, started: boolean): void {
    const emit = turn.req.onEvent;
    if (item.type === "collabAgentToolCall") return this.onCollab(turn, item);
    if (item.type === "contextCompaction" && !started) return emit({ type: "compacted" });
    if (!started) return;
    if (item.type === "commandExecution") {
      turn.items.set(item.id, item.command ?? "");
      emit({ type: "tool", summary: `Command: ${item.command}` });
    } else if (item.type === "fileChange") {
      const files = (item.changes ?? []).map((c) => c.path).join(", ");
      turn.items.set(item.id, files);
      emit({ type: "tool", summary: `File change: ${files}` });
    } else if (item.type === "mcpToolCall") {
      turn.lastMcpCall = `${item.server}: ${item.tool}`;
      emit({ type: "tool", summary: turn.lastMcpCall });
    } else if (item.type === "reasoning") {
      emit({ type: "thinkingStarted" });
    } else if (item.type === "webSearch") {
      emit({ type: "tool", summary: "Web search" });
    }
  }

  /** Codex' own subagents (multi-agent): report every agent state as a provider task. */
  private onCollab(turn: ActiveTurn, item: ThreadItem): void {
    if (item.tool === "spawnAgent") {
      const description = (item.prompt ?? "Subagent").trim().split("\n")[0].slice(0, 200);
      for (const id of item.receiverThreadIds ?? []) if (!turn.agents.has(id)) turn.agents.set(id, description);
    }
    const states = Object.entries(item.agentsStates ?? {});
    const ids = new Set([...(item.receiverThreadIds ?? []), ...states.map(([id]) => id)]);
    for (const id of ids) {
      const state = item.agentsStates?.[id];
      if (!state && item.tool !== "spawnAgent") continue;
      turn.req.onEvent({ type: "task", task: {
        id, description: turn.agents.get(id) ?? `Agent ${id.slice(0, 8)}`,
        status: AGENT_STATUS[state?.status ?? "running"] ?? "running",
        detail: state?.message ?? undefined,
      } });
    }
  }

  private onTurnCompleted(turn: ActiveTurn, t: { status: string; error?: { message: string } | null }): void {
    if (t.status === "completed") turn.done({});
    else turn.done({ incomplete: true, error: t.status === "failed" ? t.error?.message ?? "Turn failed" : undefined });
  }

  private async onServerRequest(method: string, p: any): Promise<unknown> {
    if (method === "mcpServer/elicitation/request") return this.onElicitation(p);
    const turn = this.turns.get(p?.threadId);
    const kind = method === "item/commandExecution/requestApproval" ? "command"
      : method === "item/fileChange/requestApproval" ? "edit" : undefined;
    if (!kind) throw new Error(`Unsupported request: ${method}`); // decline instead of hanging
    if (!turn) return { decision: "decline" };
    const detail = turn.items.get(p.itemId) || p.command || p.reason || "";
    const ok = await turn.req.approve({ agent: turn.req.agentLabel, kind, detail });
    return { decision: ok ? "accept" : "decline" };
  }

  /**
   * MCP elicitation: Codex uses it to ask for approval of MCP tool calls (e.g. delegation).
   * Only yes/no is supported – forms with required fields and URL mode are declined.
   */
  private async onElicitation(p: any): Promise<ElicitationResponse> {
    const turn = this.turns.get(p?.threadId);
    if (!turn || p.mode === "url" || needsFormInput(p.requestedSchema)) return DECLINE;
    const parts = [turn.lastMcpCall, p.message].filter((s): s is string => !!s);
    const detail = parts.length ? parts.join(" – ") : `MCP server "${p.serverName}"`;
    const ok = await turn.req.approve({ agent: turn.req.agentLabel, kind: "other", detail });
    return ok ? { action: "accept", content: {}, _meta: null } : DECLINE;
  }
}
