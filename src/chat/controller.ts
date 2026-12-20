import { randomUUID } from "node:crypto";
import type {
  ApprovalRequest, AuthStatus, ChatMessage, ContextUsage, Mode, ModelInfo, Provider, ProviderId, ProviderTask, TurnEvent,
} from "../core/types";
import type { ConversationStore } from "../context/store";
import { formatTokens } from "../core/tokens";
import { buildHandoff, detectCorrection } from "../context/handoff";
import { JobManager, type SubJob } from "../delegation/jobs";
import { startDelegateServer } from "../delegation/mcpServer";
import type { ApprovalView, ChatCommand, ChatEvent, ContextState, JobStatus, JobView, ModelRef, ProviderCatalog } from "../ui/protocol";

/** Character budget for the handoff context (roughly 40k tokens). */
const HANDOFF_BUDGET = 160_000;
const MAIN_AGENT = "Main agent";

export async function readProviderCatalog(providers: Record<ProviderId, Provider>): Promise<ProviderCatalog> {
  const load = async (id: ProviderId) => {
    const provider = providers[id];
    const auth = await provider.checkAuth().catch((e) => ({ ok: false, detail: String(e) }));
    const models = auth.ok ? await provider.listModels().catch(() => []) : [];
    return { auth, models };
  };
  const [claude, codex] = await Promise.all([load("claude"), load("codex")]);
  return { auth: { claude: claude.auth, codex: codex.auth }, models: [...claude.models, ...codex.models] };
}

const PROVIDER_LABELS: Record<ProviderId, string> = { claude: "Claude", codex: "GPT" };

const TASK_STATUS: Record<ProviderTask["status"], JobStatus> = {
  running: "running", done: "done", failed: "failed", cancelled: "cancelled",
};

/** Connects UI, history, providers and delegation. Holds the flow logic, nothing visual. */
export class ChatController {
  private mode: Mode;
  private models: ModelInfo[] = [];
  private auth: Record<ProviderId, AuthStatus> = {
    claude: { ok: false, detail: "not checked" },
    codex: { ok: false, detail: "not checked" },
  };
  private main?: AbortController;
  /** Assistant message of the running main turn */
  private replyId?: string;
  private activity?: { id: string; text: string; thinking: boolean };
  private approvals = new Map<string, { view: ApprovalView; resolve: (allow: boolean) => void }>();
  private jobs: JobManager;
  /** Subagents the provider started on its own (e.g. Claude's Agent tool) */
  private providerTasks = new Map<string, JobView>();
  private delegateUrl?: string;
  private server?: ReturnType<typeof startDelegateServer>;
  private disposed = false;
  private notice = "";
  /** Context of the session a running turn is filling (saved at turn end) */
  private liveContext: Partial<Record<ProviderId, ContextUsage>> = {};
  private compacting?: ProviderId;

  constructor(
    private ui: { post(msg: ChatEvent): void },
    private providers: Record<ProviderId, Provider>,
    private store: ConversationStore,
    private cwd: string,
    opts: { mode?: Mode } = {},
  ) {
    this.mode = opts.mode ?? "edit";
    this.jobs = new JobManager((job, ctl) => this.runSub(job, ctl), (n) => this.findModel(n), { cwd });
    this.jobs.onChange(() => this.postJobs());
  }

  /** Starts the local delegation server and loads accounts/models. */
  async start(catalog = readProviderCatalog(this.providers)): Promise<void> {
    this.server = startDelegateServer(this.jobs, () => this.models, () =>
      this.mode === "chat" ? undefined : this.main?.signal,
    );
    const [srv, { models, auth }] = await Promise.all([this.server, catalog]);
    if (this.disposed) return;
    this.delegateUrl = srv.url;
    this.models = models;
    this.auth = auth;
    this.ui.post({ type: "models", models, auth });
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    void this.server?.then((server) => server.close(), () => {});
  }

  get busy(): boolean { return !!this.main; }
  get needsApproval(): boolean { return this.approvals.size > 0; }

  handle(msg: ChatCommand): void {
    switch (msg.type) {
      case "send": return void this.send(msg.text, msg.model, msg.effort, msg.mode).catch((e) => {
        this.setNotice(`Chat could not be saved: ${e}`);
        this.ui.post({ type: "busy", busy: this.busy });
      });
      case "stop": return this.stop();
      case "setMode": return this.setMode(msg.mode);
      case "approve": return this.resolveApproval(msg.id, msg.allow);
      case "previewHandoff": return this.preview(msg.text, msg.model);
      case "compact": return void this.compact(msg.model, msg.target, msg.instructions).catch((e) => {
        this.setNotice(`Compaction failed: ${e}`);
      });
    }
  }

  // --- providers & models -------------------------------------------------

  private findModel(name: string): ModelInfo | undefined {
    const n = name.toLowerCase();
    return this.models.find((m) => m.id.toLowerCase() === n || m.label.toLowerCase() === n)
      ?? this.models.find((m) => m.id.toLowerCase().includes(n) || m.label.toLowerCase().includes(n));
  }

  show(): void {
    this.ui.post({
      type: "init", models: this.models, auth: this.auth, mode: this.mode,
      messages: this.store.all().map((message) => ({ ...message })), busy: this.busy,
      jobs: this.jobViews(), approvals: [...this.approvals.values()].map(({ view }) => view), notice: this.notice,
      context: this.contextState(),
      ...(this.activity && { activity: this.activity }),
    });
  }

  private contextState(): ContextState {
    const usage: ContextState["usage"] = {};
    for (const p of Object.keys(this.providers) as ProviderId[]) {
      const seen = this.store.getSeen(p);
      const context = this.liveContext[p] ?? (seen?.sessionId ? seen.context ?? {} : undefined);
      if (context) usage[p] = context;
    }
    return { usage, ...(this.compacting && { compacting: this.compacting }) };
  }

  private postContext(): void {
    this.ui.post({ type: "context", context: this.contextState() });
  }

  private setNotice(text: string): void {
    this.notice = text;
    this.ui.post({ type: "notice", text });
  }

  // --- main turn ----------------------------------------------------------

  private async send(text: string, ref: ModelRef, effortChoice: string | undefined, mode: Mode): Promise<void> {
    if (this.main) return this.setNotice("An answer is already running.");
    const model = this.models.find((m) => m.provider === ref.provider && m.id === ref.id);
    if (!model) {
      this.setNotice(`Model ${ref.id} is not available.`);
      return this.ui.post({ type: "busy", busy: false });
    }
    if (!this.auth[model.provider].ok) {
      this.setNotice(`${model.provider}: ${this.auth[model.provider].detail}`);
      return this.ui.post({ type: "busy", busy: false });
    }
    this.setMode(mode);
    if (this.notice) this.setNotice("");
    const effort = effortChoice && model.efforts?.includes(effortChoice) ? effortChoice : undefined;

    // Build the context BEFORE the new message, otherwise it would appear twice in the prompt.
    const cursor = this.store.getSeen(model.provider);
    let sessionId = cursor?.sessionId;
    const handoff = (fullHistory = false) => {
      const { text: context } = buildHandoff(this.store, model.provider, text, HANDOFF_BUDGET, fullHistory);
      return context ? `${context}\n\n--- New message ---\n${text}` : text;
    };
    const prompt = handoff();
    const fallbackPrompt = sessionId && model.provider === "codex" ? handoff(true) : undefined;
    const ctl = (this.main = new AbortController());
    this.ui.post({ type: "busy", busy: true });
    try {
      // Only preflight a handoff. Switching the dropdown alone never spends tokens.
      const usage = cursor?.context;
      if (sessionId && prompt !== text && usage?.window && usage.used !== undefined &&
          usage.used + Math.ceil(prompt.length / 4) >= usage.window * 0.9 && this.providers[model.provider].compact) {
        const outcome = await this.compactOne(model.provider, model, ctl.signal);
        this.compacting = undefined;
        this.postContext();
        if (ctl.signal.aborted || !outcome.ok) {
          this.setNotice(`${outcome.message} Message not sent.`);
          this.ui.post({ type: "restoreDraft", text });
          return;
        }
        sessionId = this.store.getSeen(model.provider)?.sessionId;
      }

      const userMsg = this.addMessage({ role: "user", text, provider: model.provider, model: model.id, effort });
      const prev = [...this.store.all()].reverse().find((m) => m.role === "user" && m.id !== userMsg.id && !m.supersededBy);
      if (prev && detectCorrection(text)) this.store.markSuperseded(prev.id, userMsg.id);

      const reply = this.addMessage({ role: "assistant", text: "", provider: model.provider, model: model.id, effort });
      this.replyId = reply.id;
      const turnTasks = new Set<string>();
      // Window size carries over until the provider reports it for this turn.
      let context: ContextUsage = { window: this.store.getSeen(model.provider)?.context?.window };
      this.setActivity(reply.id, "Working…", false);

      const result = await this.providers[model.provider].runTurn({
        prompt, model: model.id, effort, mode, cwd: this.cwd, agentLabel: MAIN_AGENT,
        sessionId, fallbackPrompt,
        delegateMcpUrl: mode === "chat" ? undefined : this.delegateUrl,
        approve: (r) => this.askApproval(r, ctl.signal),
        signal: ctl.signal,
        onEvent: (e) => {
          if (ctl.signal.aborted) return;
          if (e.type === "task") turnTasks.add(e.task.id);
          if (e.type === "context" || e.type === "compacted") {
            // Native compaction preserves the session but invalidates its previous token count.
            context = e.type === "compacted" ? { window: context.window }
              : { used: e.used ?? context.used, window: e.window ?? context.window };
            this.liveContext[model.provider] = context;
            this.postContext();
          }
          this.onEvent(reply.id, e);
        },
      }).catch((e) => ({ text: "", sessionId: undefined, incomplete: true, error: String(e) }));

      const stored = this.store.all().find((m) => m.id === reply.id);
      const incomplete = result.incomplete || ctl.signal.aborted;
      const finalText = result.text || stored?.text || "";
      this.store.update(reply.id, { text: finalText, thinking: stored?.thinking || undefined, incomplete });
      this.store.markSeen(model.provider, reply.id, incomplete ? undefined : result.sessionId, context);
      if (result.error) this.setNotice(result.error);
      this.endTasks(turnTasks, incomplete);
      this.setActivity(reply.id, "", false);
      this.ui.post({ type: "messageDone", id: reply.id, text: finalText, incomplete });
    } finally {
      this.main = undefined;
      this.replyId = undefined;
      delete this.liveContext[model.provider];
      this.postContext();
      this.ui.post({ type: "busy", busy: false });
    }
  }

  // --- compaction ---------------------------------------------------------

  private async compact(ref: ModelRef, target: ProviderId | "all" = ref.provider, instructions?: string): Promise<void> {
    if (this.main) return this.setNotice("Wait until the current answer is finished, then compact.");
    const targets = target === "all"
      ? (["claude", "codex"] as const).filter(id => this.store.getSeen(id)?.sessionId)
      : [target];
    if (!targets.length) return this.setNotice("Nothing to compact yet.");
    const ctl = (this.main = new AbortController());
    this.setNotice("");
    this.ui.post({ type: "busy", busy: true });
    const results: string[] = [];
    try {
      for (const id of targets) {
        if (ctl.signal.aborted) break;
        const result = await this.compactOne(id, ref, ctl.signal, instructions);
        results.push(result.message);
        this.setNotice(results.join(" "));
      }
    } finally {
      this.main = undefined;
      this.compacting = undefined;
      this.postContext();
      this.ui.post({ type: "busy", busy: false });
    }
  }

  private async compactOne(id: ProviderId, selected: ModelRef, signal: AbortSignal, instructions?: string) {
    const name = PROVIDER_LABELS[id];
    const cursor = this.store.getSeen(id);
    if (!cursor?.sessionId) return { ok: false, message: `Nothing to compact: this chat has no ${name} session yet.` };
    const provider = this.providers[id];
    const fail = (reason: string) => ({ ok: false, message: `${name} context was not compacted: ${reason}` });
    if (!provider.compact) return fail("Unsupported provider.");
    // The inactive session belongs to the model that produced its last reply.
    const model = id === selected.provider ? selected.id
      : this.store.all().find(m => m.id === cursor.lastMessageId)?.model;
    if (!model) return fail("No session model available.");
    this.compacting = id;
    this.postContext();
    try {
      const r = await provider.compact({
        sessionId: cursor.sessionId, model, cwd: this.cwd, signal,
        ...(id === "claude" && instructions?.trim() && { instructions: instructions.trim() }),
      });
      if (signal.aborted) return fail("Compaction stopped.");
      if (r.error) return fail(r.error);
      const context: ContextUsage = { used: r.context?.used, window: r.context?.window ?? cursor.context?.window };
      this.store.markSeen(id, cursor.lastMessageId, r.sessionId ?? cursor.sessionId, context);
      const before = r.before ?? cursor.context?.used;
      const sizes = context.used !== undefined
        ? `${before ? `${formatTokens(before)} \u2192 ` : "now "}${formatTokens(context.used)} tokens.`
        : "The new size shows after your next message.";
      const ignored = instructions?.trim() && id === "codex" ? " (GPT ignores focus instructions.)" : "";
      return { ok: true, message: `${name} context compacted: ${sizes}${ignored}` };
    } catch (e) {
      return fail(signal.aborted ? "Compaction stopped." : String(e));
    }
  }

  private onEvent(id: string, e: TurnEvent): void {
    const m = this.store.all().find((x) => x.id === id) as ChatMessage | undefined;
    switch (e.type) {
      case "text":
        if (m) m.text += e.delta; // in memory only; written at turn end
        this.ui.post({ type: "messageDelta", id, delta: e.delta });
        this.setActivity(id, "", false);
        break;
      case "thinkingStarted":
        this.setActivity(id, "Thinking…", true);
        break;
      case "thinking":
        if (m) m.thinking = (m.thinking ?? "") + e.delta;
        this.ui.post({ type: "thinkingDelta", id, delta: e.delta });
        this.setActivity(id, "Thinking…", true);
        break;
      case "tool":
        this.setActivity(id, e.summary, false);
        break;
      case "task":
        this.updateTask(e.task);
        break;
    }
  }

  /** Status line under the streaming answer; only sent when it changes. */
  private setActivity(id: string, text: string, thinking: boolean): void {
    const a = this.activity;
    if (a && a.id === id && a.text === text && a.thinking === thinking) return;
    this.activity = text ? { id, text, thinking } : undefined;
    this.ui.post({ type: "activity", id, text, thinking });
  }

  private addMessage(m: Omit<ChatMessage, "id" | "ts">): ChatMessage {
    const msg: ChatMessage = { ...m, id: randomUUID(), ts: Date.now() };
    if (msg.effort === undefined) delete msg.effort;
    this.store.add(msg);
    this.ui.post({ type: "messageAdded", message: msg });
    return msg;
  }

  private preview(text: string, ref: ModelRef): void {
    this.ui.post({ type: "handoffPreview", handoff: buildHandoff(this.store, ref.provider, text, HANDOFF_BUDGET) });
  }

  // --- subagents ----------------------------------------------------------

  private async runSub(job: SubJob, ctl: { signal: AbortSignal; onEvent: (e: TurnEvent) => void }) {
    return this.providers[job.provider].runTurn({
      prompt: job.context ? `${job.context}\n\n--- Task ---\n${job.task}` : job.task,
      model: job.model, effort: job.effort, mode: this.mode, cwd: job.cwd, // subagent inherits mode and project boundary
      agentLabel: `${job.provider === "claude" ? "Claude" : "GPT"} subagent: ${job.task.slice(0, 60)}`,
      approve: (r) => this.askApproval(r, ctl.signal),
      signal: ctl.signal, onEvent: ctl.onEvent,
    });
  }

  private updateTask(task: ProviderTask): void {
    const prev = this.providerTasks.get(task.id);
    const status = TASK_STATUS[task.status];
    const final = status !== "running";
    const view: JobView = {
      id: task.id, source: "provider", model: prev?.model ?? "Subagent", task: task.description, status,
      activity: final ? undefined : task.detail ?? prev?.activity,
      result: final ? task.detail ?? prev?.result : prev?.result,
      startedAt: prev?.startedAt ?? Date.now(),
      endedAt: final ? prev?.endedAt ?? Date.now() : undefined,
    };
    this.providerTasks.set(task.id, view);
    this.postJobs();
  }

  /** Provider subagents still marked running when their turn ended. */
  private endTasks(ids: Set<string>, incomplete: boolean): void {
    let changed = false;
    for (const id of ids) {
      const view = this.providerTasks.get(id);
      if (view?.status !== "running") continue;
      this.providerTasks.set(id, { ...view, status: incomplete ? "cancelled" : "done", activity: undefined, endedAt: Date.now() });
      changed = true;
    }
    if (changed) this.postJobs();
  }

  private postJobs(): void {
    this.ui.post({ type: "jobs", jobs: this.jobViews() });
  }

  private jobViews(): JobView[] {
    const delegated = this.jobs.list().map((j): JobView => ({
      id: j.jobId, source: "delegate", model: j.modelLabel, task: j.task, result: j.text || undefined,
      activity: j.activity, startedAt: j.startedAt, endedAt: j.endedAt,
      status: j.cancelRequested && j.state === "running" ? "cancelRequested" : j.state,
    }));
    return [...delegated, ...this.providerTasks.values()].sort((a, b) => a.startedAt - b.startedAt);
  }

  // --- approvals, stop, mode switch ---------------------------------------

  private askApproval(r: ApprovalRequest, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    const id = randomUUID();
    return new Promise((resolve) => {
      const onAbort = () => this.resolveApproval(id, false, "Expired");
      signal.addEventListener("abort", onAbort, { once: true });
      const view: ApprovalView = { ...r, id, ...(this.replyId && { messageId: this.replyId }) };
      this.approvals.set(id, {
        view,
        resolve: (allow) => {
          signal.removeEventListener("abort", onAbort);
          resolve(allow);
        },
      });
      if (this.replyId) this.setActivity(this.replyId, "Waiting for your approval…", false);
      this.ui.post({ type: "approvalRequest", ...view });
    });
  }

  private resolveApproval(id: string, allow: boolean, label = allow ? "Allowed" : "Denied"): void {
    const approval = this.approvals.get(id);
    if (!approval) return;
    this.approvals.delete(id);
    approval.resolve(allow);
    this.ui.post({ type: "approvalClosed", id, label });
    if (this.replyId && this.approvals.size === 0) this.setActivity(this.replyId, "Working…", false);
  }

  private expireApprovals(): void {
    for (const id of this.approvals.keys()) this.resolveApproval(id, false, "Expired");
  }

  private stop(): void {
    this.expireApprovals();
    this.main?.abort();
    this.jobs.cancelAll();
  }

  /** Mode switch: interrupt running work, discard open approvals. */
  private setMode(mode: Mode): void {
    if (mode === this.mode) return;
    const running = !!this.main || this.jobs.list().some((job) => job.state === "queued" || job.state === "running");
    this.mode = mode;
    if (running) {
      this.stop();
      this.setNotice("Mode changed: running tasks were interrupted and open approvals discarded. Actions already taken stay in place.");
    }
  }
}
