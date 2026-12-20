import type { AuthStatus, Mode, ModelInfo, PlanLimits, ProviderId } from "../../core/types";
import type { ContextState, WebviewToExt } from "../protocol";

declare function acquireVsCodeApi(): { postMessage(msg: WebviewToExt): void; getState(): unknown; setState(state: unknown): void };
const api = acquireVsCodeApi();
const saved = api.getState() as { latestModels?: unknown } | undefined;
export let latestModels: string[] = Array.isArray(saved?.latestModels)
  ? saved.latestModels.filter((key): key is string => typeof key === "string").slice(0, 3) : [];
export function rememberModel(key: string): void {
  latestModels = [key, ...latestModels.filter((item) => item !== key)].slice(0, 3);
  api.setState({ ...saved, latestModels });
}
export const send = (msg: WebviewToExt): void => api.postMessage(msg);

/** Only data that several modules need. DOM references live in render.ts / main.ts. */
export const state = {
  models: [] as ModelInfo[],
  auth: {} as Partial<Record<ProviderId, AuthStatus>>,
  limits: {} as Partial<Record<ProviderId, PlanLimits>>,
  limitsLoading: false,
  mode: "chat" as Mode,
  busy: false,
  context: { usage: {} } as ContextState,
};

export const MODES: { value: Mode; label: string }[] = [
  { value: "chat", label: "Chat" },
  { value: "plan", label: "Plan" },
  { value: "edit", label: "Edit with approval" },
  { value: "auto", label: "Autonomous" },
];

export const PROVIDER_NAMES: Record<ProviderId, string> = { claude: "Claude", codex: "GPT" };

export function modelLabel(provider: ProviderId, id: string): string {
  return state.models.find((m) => m.provider === provider && m.id === id)?.label ?? id;
}

const EFFORT_LABELS: Record<string, string> = {
  none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max",
};

export function effortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}
