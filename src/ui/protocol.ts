// Messages between extension and webview. Types only, no logic.
import type { ApprovalRequest, AuthStatus, ChatMessage, ContextUsage, Handoff, Mode, ModelInfo, PlanLimits, ProviderId } from "../core/types";

export interface ModelRef {
  provider: ProviderId;
  id: string;
}

/** Last used settings of a chat, restored when it is opened again. */
export interface ChatPrefs {
  model?: ModelRef;
  /** Effort per model key ("provider|id"), so switching models keeps each choice */
  efforts?: Record<string, string>;
  mode?: Mode;
}

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelRequested" | "cancelled";

/** A subagent: delegated through the MCP server, or started by the provider itself. */
export interface JobView {
  id: string;
  source: "delegate" | "provider";
  /** Model label (delegate) or agent type (provider) */
  model: string;
  task: string;
  status: JobStatus;
  /** Live output while running, final result when done */
  result?: string;
  /** Current activity, e.g. last tool call */
  activity?: string;
  startedAt: number;
  endedAt?: number;
}

export interface ChatTab {
  id: string;
  title: string;
  busy: boolean;
  needsApproval: boolean;
  prefs: ChatPrefs;
}

export interface ProviderCatalog {
  models: ModelInfo[];
  auth: Record<ProviderId, AuthStatus>;
}

export interface ApprovalView extends ApprovalRequest {
  id: string;
  /** Assistant message that was streaming when the request came in */
  messageId?: string;
}

export type ChatCommand =
  | { type: "send"; text: string; model: ModelRef; effort?: string; mode: Mode }
  | { type: "stop" }
  | { type: "setMode"; mode: Mode }
  | { type: "approve"; id: string; allow: boolean }
  | { type: "previewHandoff"; text: string; model: ModelRef }
  /** Defaults to the selected model's session. */
  | { type: "compact"; model: ModelRef; target?: ProviderId | "all"; instructions?: string };

/** Context fill level of this chat's sessions, per provider. */
export interface ContextState {
  usage: Partial<Record<ProviderId, ContextUsage>>;
  /** Provider whose session is being compacted right now */
  compacting?: ProviderId;
}

export type WebviewToExt =
  | { type: "ready" }
  | { type: "newChat" }
  | { type: "selectChat"; id: string }
  | { type: "deleteChat"; id: string }
  | { type: "savePrefs"; id: string; prefs: ChatPrefs }
  | { type: "refreshLimits" }
  | { type: "openFile"; path: string; line?: number }
  | { type: "checkPaths"; paths: string[] }
  | { type: "chat"; id: string; command: ChatCommand };

export type ChatEvent =
  | ({ type: "init"; mode: Mode; messages: ChatMessage[]; busy: boolean;
      jobs: JobView[]; approvals: ApprovalView[]; notice: string; context: ContextState;
      activity?: { id: string; text: string; thinking: boolean } } & ProviderCatalog)
  | { type: "restoreDraft"; text: string }
  | { type: "messageAdded"; message: ChatMessage }
  | { type: "messageDelta"; id: string; delta: string }
  | { type: "thinkingDelta"; id: string; delta: string }
  /** Transient status of a streaming answer; "" clears it */
  | { type: "activity"; id: string; text: string; thinking: boolean }
  | { type: "messageDone"; id: string; text: string; incomplete: boolean }
  | ({ type: "approvalRequest" } & ApprovalView)
  | { type: "approvalClosed"; id: string; label: string }
  | { type: "jobs"; jobs: JobView[] }
  | { type: "handoffPreview"; handoff: Handoff }
  | { type: "busy"; busy: boolean }
  | { type: "notice"; text: string }
  | { type: "context"; context: ContextState }
  | ({ type: "models" } & ProviderCatalog);

export type ExtToWebview =
  | { type: "chats"; activeId: string; tabs: ChatTab[] }
  | { type: "limits"; limits: Partial<Record<ProviderId, PlanLimits>>; loading: boolean }
  | { type: "paths"; existing: string[]; missing: string[] }
  | { type: "chat"; id: string; event: ChatEvent };
