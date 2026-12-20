import { existsSync } from "node:fs";
import * as path from "node:path";
import { query, type CanUseTool, type EffortLevel, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  ApprovalHandler, AuthStatus, CompactRequest, CompactResult, Mode, ModelInfo, PlanLimits, Provider, ProviderTask, TurnRequest, TurnResult, UsageWindow,
} from "../core/types";

const DELEGATE_TOOLS = "mcp__delegate__*";
const PATH_KEYS = ["file_path", "path", "notebook_path"];

/** true if p lies inside cwd (relative paths count as inside cwd). */
export function isInside(cwd: string, p: string): boolean {
  const rel = path.relative(cwd, path.resolve(cwd, p));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function approvalKind(tool: string): "command" | "edit" | "other" {
  if (tool === "Bash") return "command";
  return ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool) ? "edit" : "other";
}

function compact(input: Record<string, unknown>): string {
  const s = typeof input.command === "string" ? input.command : JSON.stringify(input);
  return s.length > 500 ? s.slice(0, 500) + "…" : s;
}

export interface ModeContext {
  mode: Mode;
  cwd: string;
  agentLabel: string;
  approve: ApprovalHandler;
}

/** Builds the canUseTool callback: paths outside cwd are always denied. */
export function makeCanUseTool(ctx: ModeContext): CanUseTool {
  return async (tool, input, opts) => {
    const paths = [...PATH_KEYS.map((k) => input[k]), opts.blockedPath].filter(
      (v): v is string => typeof v === "string",
    );
    if (paths.some((p) => !isInside(ctx.cwd, p))) {
      return { behavior: "deny", message: "Path is outside the project folder." };
    }
    // shortcut: Bash commands are not parsed; paths inside the command text cannot be checked. Use a sandbox if needed.
    if (ctx.mode === "edit" && tool !== "Read" && tool !== "Grep" && tool !== "Glob") {
      const ok = await ctx.approve({ agent: ctx.agentLabel, kind: approvalKind(tool), detail: `${tool}: ${compact(input)}` });
      if (!ok) return { behavior: "deny", message: "Denied by the user." };
    }
    return { behavior: "allow" };
  };
}

/** Pure mapping mode -> SDK options (without model/session/MCP). */
export function optionsForMode(ctx: ModeContext): Partial<Options> {
  switch (ctx.mode) {
    case "chat": return { tools: [] };
    case "plan": return { permissionMode: "plan", canUseTool: makeCanUseTool(ctx) };
    case "edit": return { permissionMode: "default", canUseTool: makeCanUseTool(ctx) };
    case "auto": return { permissionMode: "acceptEdits", canUseTool: makeCanUseTool(ctx) };
  }
}

/** Bundled executable (scripts/copy-bin.mjs); otherwise the SDK looks for one itself. */
const PACKED_CLAUDE = path.resolve(__dirname, "..", "bin", "claude.exe");

export function buildOptions(req: TurnRequest, abortController: AbortController, model?: ModelInfo): Options {
  const delegate = req.delegateMcpUrl;
  const effort = req.effort && model?.efforts?.includes(req.effort) ? req.effort as EffortLevel : undefined;
  return {
    model: req.model,
    cwd: req.cwd,
    resume: req.sessionId,
    abortController,
    includePartialMessages: true,
    // Show what Claude thinks (summaries) and what its subagents are doing.
    ...(model?.adaptiveThinking && { thinking: { type: "adaptive", display: "summarized" } }),
    ...(effort && { effort }),
    agentProgressSummaries: true,
    ...(existsSync(PACKED_CLAUDE) && { pathToClaudeCodeExecutable: PACKED_CLAUDE }),
    settingSources: [], // local user settings must not change permissions
    ...optionsForMode(req),
    ...(delegate && {
      mcpServers: { delegate: { type: "http", url: delegate } },
      allowedTools: [DELEGATE_TOOLS],
    }),
  };
}

/** Short-lived query, only to read account/models/limits. */
async function withShortQuery<T>(fn: (q: ReturnType<typeof query>) => Promise<T>): Promise<T> {
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  const prompt = (async function* () { await hold; })();
  const q = query({ prompt, options: { settingSources: [], tools: [], ...(existsSync(PACKED_CLAUDE) && { pathToClaudeCodeExecutable: PACKED_CLAUDE }) } });
  try { return await fn(q); } finally { release(); q.close(); }
}

interface ClaudeWindow { utilization: number | null; utilization_precise?: number | null; resets_at: string | null }
type ClaudeRateLimits = { [key: string]: unknown; model_scoped?: (ClaudeWindow & { display_name: string })[] };

const WINDOW_LABELS: [string, string][] = [
  ["five_hour", "5h"], ["seven_day", "Weekly"], ["seven_day_opus", "Weekly Opus"],
  ["seven_day_sonnet", "Weekly Sonnet"], ["seven_day_oauth_apps", "Weekly apps"],
];

/** Converts the SDK's plan rate limits into display windows. */
export function claudeLimits(limits: ClaudeRateLimits | null | undefined): UsageWindow[] {
  if (!limits) return [];
  const toWindow = (label: string, w: ClaudeWindow): UsageWindow => ({
    label,
    usedPercent: w.utilization_precise ?? w.utilization ?? undefined,
    resetsAt: w.resets_at ? Date.parse(w.resets_at) || undefined : undefined,
  });
  const out: UsageWindow[] = [];
  for (const [key, label] of WINDOW_LABELS) {
    const w = limits[key] as ClaudeWindow | null | undefined;
    if (w && (w.utilization != null || w.utilization_precise != null)) out.push(toWindow(label, w));
  }
  for (const w of limits.model_scoped ?? []) out.push(toWindow(`Weekly ${w.display_name}`, w));
  return out;
}

export class ClaudeProvider implements Provider {
  readonly id = "claude" as const;
  private models?: Promise<ModelInfo[]>;

  async checkAuth(): Promise<AuthStatus> {
    try {
      const a = await withShortQuery((q) => q.accountInfo());
      if (a.apiProvider && a.apiProvider !== "firstParty") return { ok: true, detail: `Claude Code (${a.apiProvider})` };
      if (!a.subscriptionType && !a.apiKeySource && !a.tokenSource) return { ok: false, detail: "not signed in (run `claude` and /login)" };
      return { ok: true, detail: a.subscriptionType ? `Claude subscription (${a.subscriptionType})` : "Claude (API key)" };
    } catch (e) {
      return { ok: false, detail: `Claude Code unreachable: ${errorText(e)}` };
    }
  }

  listModels(): Promise<ModelInfo[]> {
    this.models ??= withShortQuery((q) => q.supportedModels())
      .then((ms) => ms.map((m): ModelInfo => ({
        provider: "claude", id: m.value, label: m.displayName,
        efforts: m.supportsEffort ? m.supportedEffortLevels ?? [] : [],
        adaptiveThinking: m.supportsAdaptiveThinking,
      })))
      .catch((e) => { this.models = undefined; throw e; });
    return this.models;
  }

  async readLimits(): Promise<PlanLimits> {
    // The SDK marks this API as experimental; fail soft if it changes.
    const usage = await withShortQuery((q) => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
    if (!usage.rate_limits_available) return { windows: [], note: "Plan limits are not available for this sign-in" };
    const windows = claudeLimits(usage.rate_limits as ClaudeRateLimits | null);
    return windows.length ? { windows } : { windows, note: "No usage data reported" };
  }

  async runTurn(req: TurnRequest): Promise<TurnResult> {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (req.signal.aborted) ac.abort();
    req.signal.addEventListener("abort", onAbort);
    const r: TurnResult = { text: "", incomplete: true };
    const state: StreamState = { thinking: false, tasks: new Map() };
    try {
      const model = (await this.models?.catch(() => undefined))?.find((m) => m.id === req.model);
      for await (const msg of query({ prompt: req.prompt, options: buildOptions(req, ac, model) })) {
        handleMessage(msg, req, r, state);
      }
    } catch (e) {
      if (!req.signal.aborted) r.error = errorText(e);
    } finally {
      req.signal.removeEventListener("abort", onAbort);
    }
    if (req.signal.aborted) r.incomplete = true;
    return r;
  }

  /** Runs Claude Code's own /compact on the session. */
  async compact(req: CompactRequest): Promise<CompactResult> {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (req.signal.aborted) ac.abort();
    req.signal.addEventListener("abort", onAbort);
    const out: CompactResult = {};
    let compacted = false;
    try {
      const prompt = `/compact ${req.instructions?.trim() ?? ""}`.trim();
      for await (const msg of query({ prompt, options: {
        model: req.model, cwd: req.cwd, resume: req.sessionId, abortController: ac, tools: [], settingSources: [],
        ...(existsSync(PACKED_CLAUDE) && { pathToClaudeCodeExecutable: PACKED_CLAUDE }),
      } })) {
        if ("session_id" in msg && msg.session_id) out.sessionId = msg.session_id;
        if (msg.type === "system" && msg.subtype === "compact_boundary") {
          compacted = true;
          out.before = msg.compact_metadata.pre_tokens;
          if (msg.compact_metadata.post_tokens) out.context = { used: msg.compact_metadata.post_tokens };
        } else if (msg.type === "result" && (msg.subtype !== "success" || msg.is_error)) {
          out.error = msg.subtype === "success" ? msg.result : msg.errors?.join("; ") || msg.subtype;
        }
      }
      if (!compacted && !out.error && !req.signal.aborted) out.error = "Claude did not compact the conversation.";
    } catch (e) {
      out.error = req.signal.aborted ? "Compaction stopped." : errorText(e);
    } finally {
      req.signal.removeEventListener("abort", onAbort);
    }
    if (req.signal.aborted) out.error ??= "Compaction stopped.";
    return out;
  }

  dispose(): void { this.models = undefined; }
}

interface StreamState {
  /** Thinking text was already emitted (separate further blocks) */
  thinking: boolean;
  /** Subagent task id -> description */
  tasks: Map<string, string>;
  /** Model of the main agent's latest answer (key into the result's modelUsage) */
  model?: string;
  /** Tokens in the context after the latest model call */
  used?: number;
}

const TASK_STATUS: Record<string, ProviderTask["status"]> = { completed: "done", failed: "failed", stopped: "cancelled" };

export function handleMessage(msg: SDKMessage, req: TurnRequest, r: TurnResult, state: StreamState = { thinking: false, tasks: new Map() }): void {
  if ("session_id" in msg && msg.session_id) r.sessionId = msg.session_id;
  switch (msg.type) {
    case "stream_event": {
      if (msg.parent_tool_use_id) break; // subagent output is shown through task events
      const ev = msg.event;
      if (ev.type === "content_block_start") {
        if (ev.content_block.type === "thinking" || ev.content_block.type === "redacted_thinking") {
          req.onEvent({ type: "thinkingStarted" });
          if (state.thinking) req.onEvent({ type: "thinking", delta: "\n\n" });
        } else if (ev.content_block.type === "text" && r.text && !r.text.endsWith("\n")) {
          // Text after a tool call: keep the parts apart.
          r.text += "\n\n";
          req.onEvent({ type: "text", delta: "\n\n" });
        }
      } else if (ev.type === "content_block_delta") {
        if (ev.delta.type === "text_delta") {
          r.text += ev.delta.text;
          req.onEvent({ type: "text", delta: ev.delta.text });
        } else if (ev.delta.type === "thinking_delta" && ev.delta.thinking) {
          state.thinking = true;
          req.onEvent({ type: "thinking", delta: ev.delta.thinking });
        }
      }
      break;
    }
    case "assistant": {
      if (msg.parent_tool_use_id) break;
      // Everything the model read plus what it wrote is in the context now.
      const u = msg.message.usage;
      if (u) {
        const used = u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + u.output_tokens;
        state.model = msg.message.model;
        if (used > 0 && used !== state.used) {
          state.used = used;
          req.onEvent({ type: "context", used });
        }
      }
      for (const b of msg.message.content) {
        if (b.type === "tool_use") req.onEvent({ type: "tool", summary: `${b.name}: ${compact(b.input as Record<string, unknown>)}` });
      }
      break;
    }
    case "system":
      if (msg.subtype === "compact_boundary") {
        req.onEvent({ type: "compacted" });
        state.used = msg.compact_metadata.post_tokens || undefined;
        if (state.used) req.onEvent({ type: "context", used: state.used });
      } else if (msg.subtype === "task_started") {
        if (msg.skip_transcript || msg.ambient || (msg.task_type && msg.task_type !== "local_agent" && !msg.subagent_type)) break;
        const description = msg.subagent_type ? `${msg.subagent_type}: ${msg.description}` : msg.description;
        state.tasks.set(msg.task_id, description);
        req.onEvent({ type: "task", task: { id: msg.task_id, description, status: "running" } });
      } else if (msg.subtype === "task_progress") {
        const description = state.tasks.get(msg.task_id);
        if (description === undefined) break;
        const detail = msg.summary ?? (msg.last_tool_name ? `Using ${msg.last_tool_name}` : undefined);
        req.onEvent({ type: "task", task: { id: msg.task_id, description, status: "running", detail } });
      } else if (msg.subtype === "task_notification") {
        const description = state.tasks.get(msg.task_id);
        if (description === undefined) break;
        req.onEvent({ type: "task", task: {
          id: msg.task_id, description, status: TASK_STATUS[msg.status] ?? "done", detail: msg.summary || undefined,
        } });
      }
      break;
    case "result": {
      req.onEvent({ type: "usage", inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens });
      const usage = msg.modelUsage ?? {};
      const window = (state.model && usage[state.model]?.contextWindow) || Object.values(usage)[0]?.contextWindow;
      if (window) req.onEvent({ type: "context", used: state.used, window });
      if (msg.subtype === "success" && !msg.is_error) r.incomplete = false;
      else r.error = msg.subtype === "success" ? msg.result : msg.errors?.join("; ") || msg.subtype;
      break;
    }
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
