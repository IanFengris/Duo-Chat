import type { AuthStatus, ChatMessage, ContextUsage, Handoff, PlanLimits, ProviderId, UsageWindow } from "../../core/types";
import type { JobView } from "../protocol";
import { formatTokens } from "../../core/tokens";
import { renderMarkdown } from "./markdown";
import { effortLabel, modelLabel, PROVIDER_NAMES } from "./state";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// ---- messages ---------------------------------------------------------------

/**
 * An answer is split into segments: when an approval card appears while the answer streams,
 * the card goes below the text so far and later text continues below the card.
 */
interface Segment { el: HTMLElement; start: number }

export interface MessageNode {
  root: HTMLElement;
  role: ChatMessage["role"];
  text: string;
  segments: Segment[];
  thinking: string;
  thinkingActive: boolean;
  thinkingBox?: HTMLDetailsElement;
  status: HTMLElement;
  /** File path candidates in the rendered text */
  paths: Set<string>;
}

export function createMessage(m: ChatMessage): MessageNode {
  const root = el("div", `msg ${m.role}`);
  const effort = m.effort ? ` · ${effortLabel(m.effort)}` : "";
  const who = el("div", "who", m.role === "user"
    ? `You → ${modelLabel(m.provider, m.model)}${effort}`
    : `${PROVIDER_NAMES[m.provider]} · ${modelLabel(m.provider, m.model)}${effort}`);
  const body = el("div", "body");
  const status = el("div", "status");
  status.hidden = true;
  root.append(who, body, status);
  const node: MessageNode = {
    root, role: m.role, text: m.text, segments: [{ el: body, start: 0 }], thinking: m.thinking ?? "",
    thinkingActive: false, status, paths: new Set(),
  };
  renderBody(node);
  renderThinking(node);
  markIncomplete(node, !!m.incomplete);
  return node;
}

/** Redraws the text of all segments. User text stays verbatim; answers are Markdown. */
export function renderBody(node: MessageNode): void {
  node.paths = new Set();
  node.segments.forEach((seg, i) => {
    const end = node.segments[i + 1]?.start ?? node.text.length;
    const part = node.text.slice(seg.start, end);
    if (node.role === "user") seg.el.textContent = part;
    else for (const p of renderMarkdown(seg.el, part)) node.paths.add(p);
    seg.el.hidden = !part.trim() && i > 0;
  });
}

/** Puts an element (an approval card) after the text streamed so far; later text goes below it. */
export function insertIntoMessage(node: MessageNode, element: HTMLElement): void {
  const body = el("div", "body");
  node.status.before(element, body);
  node.segments.push({ el: body, start: node.text.length });
  renderBody(node);
}

export function renderThinking(node: MessageNode): void {
  if (!node.thinking && !node.thinkingActive) {
    node.thinkingBox?.remove();
    node.thinkingBox = undefined;
    return;
  }
  if (!node.thinkingBox) {
    node.thinkingBox = el("details", "thinking");
    node.thinkingBox.append(el("summary"), el("div", "thinking-body"));
    node.root.firstElementChild!.after(node.thinkingBox);
  }
  const box = node.thinkingBox;
  box.classList.toggle("active", node.thinkingActive);
  box.firstElementChild!.textContent = node.thinkingActive ? "Thinking…" : "Thought process";
  const content = box.lastElementChild as HTMLElement;
  if (node.thinking) renderMarkdown(content, node.thinking);
  else content.textContent = node.thinkingActive
    ? "No summary yet – the model has not shared its thoughts so far."
    : "The model did not share a summary of its thoughts.";
}

export function setStatus(node: MessageNode, text: string, thinking: boolean): void {
  node.status.textContent = text;
  node.status.hidden = !text;
  if (node.thinkingActive !== thinking) {
    node.thinkingActive = thinking;
    renderThinking(node);
  }
}

export function markIncomplete(node: MessageNode, incomplete: boolean): void {
  const who = node.root.firstElementChild as HTMLElement;
  who.querySelector(".tag")?.remove();
  if (incomplete) who.append(el("span", "tag", "incomplete"));
}

// ---- approvals ----------------------------------------------------------------

export interface ApprovalCard {
  root: HTMLElement;
  buttons: HTMLButtonElement[];
}

const KIND_LABELS: Record<string, string> = { command: "Command", edit: "File change", other: "Tool call" };

export function createApproval(
  a: { agent: string; kind: string; detail: string },
  onAnswer: (allow: boolean) => void,
): ApprovalCard {
  const root = el("div", "card");
  const allow = el("button", undefined, "Allow");
  const deny = el("button", "secondary", "Deny");
  const pre = el("pre", undefined, a.detail);
  const actions = el("div", "card-actions");
  actions.append(allow, deny);
  root.append(el("strong", undefined, `${a.agent} · ${KIND_LABELS[a.kind] ?? a.kind}`), pre, actions);
  const card = { root, buttons: [allow, deny] };
  allow.onclick = () => { closeApproval(card, "Allowed"); onAnswer(true); };
  deny.onclick = () => { closeApproval(card, "Denied"); onAnswer(false); };
  return card;
}

export function closeApproval(card: ApprovalCard, label: string): void {
  card.buttons.forEach((b) => (b.disabled = true));
  card.root.classList.add("done");
  if (!card.root.querySelector(".state")) card.root.append(el("div", "state", label));
}

// ---- subagents ----------------------------------------------------------------

export interface JobNode {
  root: HTMLDetailsElement;
  title: HTMLElement;
  meta: HTMLElement;
  activity: HTMLElement;
  result: HTMLElement;
  job?: JobView;
}

const STATUS_LABELS: Record<JobView["status"], string> = {
  queued: "Queued", running: "Running", done: "Done", failed: "Failed",
  cancelRequested: "Stopping…", cancelled: "Cancelled",
};

export function isRunning(j: JobView): boolean {
  return j.status === "queued" || j.status === "running" || j.status === "cancelRequested";
}

export function createJob(): JobNode {
  const root = el("details", "job");
  const summary = el("summary");
  const title = el("span", "job-title");
  const meta = el("span", "job-meta");
  summary.append(el("span", "job-dot"), title, meta);
  const activity = el("div", "job-activity");
  const result = el("pre", "job-result");
  root.append(summary, activity, result);
  return { root, title, meta, activity, result };
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function updateJob(node: JobNode, j: JobView, now = Date.now()): void {
  const output = node.result;
  const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 20;
  node.job = j;
  node.root.dataset.status = j.status;
  node.title.textContent = j.task;
  node.title.title = j.task;
  const elapsed = formatDuration((j.endedAt ?? now) - j.startedAt);
  node.meta.textContent = `${j.model} · ${STATUS_LABELS[j.status]} · ${elapsed}`;
  node.activity.textContent = j.activity ?? "";
  node.activity.hidden = !j.activity;
  output.textContent = j.result ?? (isRunning(j) ? "No output yet." : "No result.");
  if (follow) output.scrollTop = output.scrollHeight;
}

// ---- accounts & plan limits -------------------------------------------------------

function resetText(at: number, now = Date.now()): string {
  const diff = at - now;
  if (diff <= 0) return "resets now";
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `resets in ${mins} min`;
  if (mins < 48 * 60) return `resets in ${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `resets ${new Date(at).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}`;
}

/** Reset time next to a ring: "resets in 34m", "resets in 2h 10m", or "resets Sat 14:00" when more than a day away. */
export function shortReset(at: number, now = Date.now()): string {
  const mins = Math.max(0, Math.round((at - now) / 60000));
  if (mins < 60) return `resets in ${mins}m`;
  if (mins < 24 * 60) return `resets in ${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `resets ${new Date(at).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`;
}

const SVG = "http://www.w3.org/2000/svg";
const RING_R = 8.25;
const RING_C = 2 * Math.PI * RING_R;

/** Hollow ring whose outline fills clockwise with `used` percent; colours warn from 70 % and 90 %. */
function ringGraphic(wrap: HTMLElement, used: number | undefined): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  const circle = (cls: string) => {
    const c = document.createElementNS(SVG, "circle");
    c.setAttribute("cx", "10");
    c.setAttribute("cy", "10");
    c.setAttribute("r", String(RING_R));
    c.setAttribute("class", cls);
    return c;
  };
  const fill = circle("ring-fill");
  fill.setAttribute("stroke-dasharray", `${(RING_C * (used ?? 0)) / 100} ${RING_C}`);
  if (used !== undefined && used >= 90) wrap.classList.add("high");
  else if (used !== undefined && used >= 70) wrap.classList.add("warn");
  svg.append(circle("ring-track"));
  if (used) svg.append(fill); // no arc at 0 %, the round line end would draw a dot
  return svg;
}

/** A hollow ring that fills clockwise with the used share of a limit window. */
function limitRing(short: string, name: string, w: UsageWindow | undefined, loading: boolean): HTMLElement {
  const used = w?.usedPercent === undefined ? undefined : Math.min(100, Math.max(0, w.usedPercent));
  const wrap = el("span", "ring");
  wrap.append(ringGraphic(wrap, used), el("span", "ring-label", short));
  if (used !== undefined) wrap.append(el("span", "ring-pct", `${Math.round(used)}%`));
  if (w?.resetsAt) wrap.append(el("span", "ring-reset", shortReset(w.resetsAt)));
  if (loading && !w) wrap.classList.add("loading");

  const pct = used === undefined ? "unknown" : `${Math.round(used)}% used`;
  const reset = w?.resetsAt ? ` · ${resetText(w.resetsAt)} (${new Date(w.resetsAt).toLocaleString()})` : "";
  wrap.title = w ? `${name} limit: ${pct}${reset}` : loading ? `${name} limit: loading…` : `${name} limit: not reported`;
  wrap.setAttribute("role", "meter");
  wrap.setAttribute("aria-label", `${name} limit`);
  wrap.setAttribute("aria-valuemin", "0");
  wrap.setAttribute("aria-valuemax", "100");
  if (used !== undefined) wrap.setAttribute("aria-valuenow", String(Math.round(used)));
  wrap.setAttribute("aria-valuetext", wrap.title);
  return wrap;
}

export function renderAccount(provider: ProviderId, auth: AuthStatus | undefined, limits: PlanLimits | undefined, loading: boolean): HTMLElement {
  const head = el("div", `account-head ${auth ? auth.ok ? "ok" : "bad" : ""}`);
  head.append(el("span", "account-text", `${PROVIDER_NAMES[provider]}: ${auth ? auth.detail : "unknown"}`));
  if (!auth?.ok || (!limits && !loading)) return head;
  const windows = limits?.windows ?? [];
  const fiveHour = windows.find((w) => w.label === "5h");
  const weekly = windows.find((w) => w.label === "Weekly");
  if (limits && !fiveHour && !weekly) {
    if (limits.note) head.title = limits.note;
    return head;
  }
  const rings = el("span", "rings");
  rings.append(limitRing("5h", "5-hour", fiveHour, loading), limitRing("weekly", "Weekly", weekly, loading));
  // Other windows (e.g. per-model weekly limits) only in the tooltip, to keep the view small.
  const extra = windows.filter((w) => w !== fiveHour && w !== weekly && w.usedPercent !== undefined);
  if (extra.length) rings.title = extra.map((w) => `${w.label}: ${Math.round(w.usedPercent!)}% used`).join("\n");
  head.append(rings);
  return head;
}

// ---- context window ----------------------------------------------------------------

const CONTEXT_PROVIDERS = Object.keys(PROVIDER_NAMES) as ProviderId[];

/**
 * The context rings next to the send button: how full the Claude and the GPT session are.
 * Both rings share a button that opens the session picker.
 */
export function renderContextRings(
  button: HTMLButtonElement, selected: ProviderId | undefined,
  usage: Partial<Record<ProviderId, ContextUsage>>,
  opts: { compacting: ProviderId | undefined; busy: boolean },
): void {
  button.className = "context-rings";
  button.replaceChildren();
  const lines: string[] = [];
  for (const provider of CONTEXT_PROVIDERS) {
    const name = PROVIDER_NAMES[provider];
    const u = usage[provider];
    const compacting = opts.compacting === provider;
    const pct = u?.used !== undefined && u.window ? Math.min(100, Math.max(0, (u.used / u.window) * 100)) : undefined;
    const item = el("span", "ring");
    item.classList.toggle("selected", provider === selected);
    item.classList.toggle("compacting", compacting);
    // While compacting, a quarter arc spins around the ring.
    item.append(ringGraphic(item, compacting ? 25 : pct), el("span", "ring-label", name));
    const label = compacting ? "…" : pct !== undefined ? `${Math.round(pct)}%`
      : u?.used !== undefined ? formatTokens(u.used) : u ? "?" : "0%";
    item.append(el("span", "ring-pct", label));
    button.append(item);

    if (compacting) lines.push(`${name} context: compacting…`);
    else if (!u) lines.push(`${name} context: no session in this chat yet`);
    else {
      const size = u.used === undefined
        ? "size not known yet, it updates with the next message"
        : `${formatTokens(u.used)}${u.window ? ` of ${formatTokens(u.window)} tokens (${Math.round(pct!)}%)` : " tokens"}`;
      lines.push(`${name} context: ${size}`);
    }
  }
  const available = !!(usage.claude || usage.codex);
  if (available && !opts.compacting && !opts.busy) lines.push("Choose which sessions to compact");
  const title = lines.join("\n");
  button.title = title;
  button.setAttribute("aria-label", title);
  button.hidden = !selected;
  button.disabled = !!opts.compacting || opts.busy || !selected || !available;
}

// ---- handoff preview ---------------------------------------------------------------

const PART_LABELS: Record<string, string> = {
  verbatim: "Verbatim",
  summary: "Summary",
  excerpt: "Original passage",
  missed: "Catch-up",
};

export function renderHandoff(target: HTMLElement, h: Handoff | undefined): void {
  if (!h) return target.replaceChildren();
  const root = el("details");
  root.append(el("summary", undefined, `Handoff preview (${h.parts.length} parts)`));
  if (h.truncated) root.append(el("div", "warn", "Warning: a required original excerpt no longer fit into the budget."));
  for (const p of h.parts) {
    root.append(el("strong", undefined, PART_LABELS[p.kind] ?? p.kind), el("pre", undefined, p.text));
  }
  target.replaceChildren(root);
}
