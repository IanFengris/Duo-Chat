// Shared contracts. Every module depends ONLY on this file, not on each other.

export type ProviderId = "claude" | "codex";

/** chat = no tools, plan = read only, edit = changes only after approval, auto = works on its own inside the project */
export type Mode = "chat" | "plan" | "edit" | "auto";

export interface ModelInfo {
  provider: ProviderId;
  /** Identifier as passed to the provider */
  id: string;
  label: string;
  /** Reasoning effort levels the model accepts, lowest first. Empty or missing = not configurable. */
  efforts?: string[];
  /** Effort the provider uses when none is given */
  defaultEffort?: string;
  /** Claude only: model supports adaptive thinking (needed to request thinking summaries) */
  adaptiveThinking?: boolean;
}

export interface AuthStatus {
  ok: boolean;
  /** Human readable, e.g. "Claude subscription (max)" or "not signed in" */
  detail: string;
}

/** One usage window of a subscription plan, e.g. the 5-hour or the weekly limit. */
export interface UsageWindow {
  label: string;
  /** 0–100; undefined when unknown */
  usedPercent?: number;
  /** Unix time in ms */
  resetsAt?: number;
}

export interface PlanLimits {
  windows: UsageWindow[];
  /** Why there is nothing to show, e.g. "not available for API keys" */
  note?: string;
}

/** An action that must be approved in "edit" mode. */
export interface ApprovalRequest {
  /** e.g. "Main agent" or "GPT agent: draft tests" */
  agent: string;
  kind: "command" | "edit" | "other";
  /** Command, diff or file list */
  detail: string;
}
export type ApprovalHandler = (req: ApprovalRequest) => Promise<boolean>;

/** A subagent the provider started on its own (e.g. Claude's Agent tool). */
export interface ProviderTask {
  id: string;
  description: string;
  status: "running" | "done" | "failed" | "cancelled";
  /** Latest progress line or final summary */
  detail?: string;
}

/** Streaming events of a turn, provider independent. */
export type TurnEvent =
  | { type: "text"; delta: string }
  /** Reasoning summary text (only what the provider exposes) */
  | { type: "thinking"; delta: string }
  /** The model started reasoning; deltas may follow or not */
  | { type: "thinkingStarted" }
  | { type: "tool"; summary: string }
  | { type: "task"; task: ProviderTask }
  /** The provider shortened its context (Claude compact_boundary / Codex contextCompaction). */
  | { type: "compacted" }
  | { type: "usage"; inputTokens: number; outputTokens: number }
  /** How full the session's context window is after the latest model call. */
  | ({ type: "context" } & ContextUsage);

/** Fill level of a provider session's context window, in tokens. */
export interface ContextUsage {
  /** Tokens in the context; undefined when unknown (e.g. right after a Codex compaction) */
  used?: number;
  /** Size of the context window */
  window?: number;
}

export interface CompactRequest {
  /** Session to compact */
  sessionId: string;
  model: string;
  cwd: string;
  /** Optional focus for the summary ("/compact keep the API decisions"); not every provider supports it */
  instructions?: string;
  signal: AbortSignal;
}

export interface CompactResult {
  /** Session to continue with (may be the same) */
  sessionId?: string;
  /** Context after compacting, as far as the provider reports it */
  context?: ContextUsage;
  /** Context size before compacting, if reported */
  before?: number;
  error?: string;
}

export interface TurnRequest {
  /** Fully assembled prompt incl. handoff context. */
  prompt: string;
  model: string;
  /** Reasoning effort; undefined = provider default */
  effort?: string;
  mode: Mode;
  /** Project folder; boundary for all agents */
  cwd: string;
  /** Provider session from this chat's last turn (to resume), if any */
  sessionId?: string;
  /** Prompt with the full handoff context for a new thread. */
  fallbackPrompt?: string;
  /** URL of the local delegation MCP server (only set for the main agent) */
  delegateMcpUrl?: string;
  /** Name shown in approval dialogs */
  agentLabel: string;
  approve: ApprovalHandler;
  signal: AbortSignal;
  onEvent: (e: TurnEvent) => void;
}

export interface TurnResult {
  text: string;
  /** Session for the next turn; undefined if the provider has none */
  sessionId?: string;
  /** true on abort or error mid-stream */
  incomplete: boolean;
  error?: string;
}

export interface Provider {
  readonly id: ProviderId;
  checkAuth(): Promise<AuthStatus>;
  listModels(): Promise<ModelInfo[]>;
  /** Subscription usage limits, if the provider exposes them */
  readLimits?(): Promise<PlanLimits>;
  runTurn(req: TurnRequest): Promise<TurnResult>;
  /** Summarizes the session's history so its context shrinks. */
  compact?(req: CompactRequest): Promise<CompactResult>;
  dispose(): void;
}

/** One message in the local history. */
export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** Assistant: who answered. User: who the message was sent to. */
  provider: ProviderId;
  model: string;
  /** Effort used for this turn */
  effort?: string;
  /** Assistant only: reasoning summary, if the provider exposed one */
  thinking?: string;
  /** Answer incomplete (abort/error) */
  incomplete?: boolean;
  /** Superseded by a later correction; points to the replacing message */
  supersededBy?: string;
  ts: number;
}

/** Part of a handoff, for the collapsible preview. */
export interface HandoffPart {
  kind: "verbatim" | "summary" | "excerpt" | "missed";
  messageIds: string[];
  text: string;
}
export interface Handoff {
  /** Full context text for the prompt (without the new user question) */
  text: string;
  parts: HandoffPart[];
  /** true if a required original excerpt no longer fit into the budget */
  truncated: boolean;
}
