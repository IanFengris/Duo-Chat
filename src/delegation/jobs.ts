import { randomUUID } from "node:crypto";
import type { ModelInfo, ProviderId, TurnEvent, TurnResult } from "../core/types";

export interface SubJob {
  provider: ProviderId;
  model: string;
  effort?: string;
  task: string;
  context: string;
  cwd: string;
  write: boolean;
}
export type RunSub = (job: SubJob, ctl: { signal: AbortSignal; onEvent: (e: TurnEvent) => void }) => Promise<TurnResult>;

export type JobState = "queued" | "running" | "done" | "failed" | "cancelled";

export interface JobInfo {
  jobId: string;
  model: string;
  /** Display name of the resolved model */
  modelLabel: string;
  task: string;
  expected: string;
  write: boolean;
  state: JobState;
  /** Cancel requested, but not yet confirmed finished */
  cancelRequested: boolean;
  /** Result text or error message; streamed output while running */
  text: string;
  /** What the subagent is doing right now */
  activity?: string;
  startedAt: number;
  endedAt?: number;
}

export interface StartArgs {
  model: string;
  task: string;
  context: string;
  expected: string;
  effort?: string;
  write?: boolean;
  cwd?: string;
}

interface Job extends JobInfo {
  sub?: SubJob;
  args: StartArgs;
  cwd: string;
  abort: AbortController;
  discarded?: boolean;
}

const FINAL: JobState[] = ["done", "failed", "cancelled"];
/** Live output changes are batched to at most one UI update per interval. */
const LIVE_UPDATE_MS = 200;

export class JobManager {
  private jobs = new Map<string, Job>();
  private listeners = new Set<() => void>();
  private maxParallel: number;
  private defaultCwd: string;
  private liveTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private runSub: RunSub,
    private resolveModel: (name: string) => ModelInfo | undefined,
    opts: { maxParallel?: number; cwd?: string } = {},
  ) {
    this.maxParallel = opts.maxParallel ?? 4;
    this.defaultCwd = opts.cwd ?? process.cwd();
  }

  /** Registers a UI listener; returns the unsubscribe function. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  start(args: StartArgs): { jobId: string } {
    const info = this.resolveModel(args.model);
    const job: Job = {
      jobId: randomUUID(),
      model: args.model,
      modelLabel: info?.label ?? args.model,
      task: args.task,
      expected: args.expected,
      write: args.write ?? false,
      state: "queued",
      cancelRequested: false,
      text: "",
      startedAt: Date.now(),
      args,
      cwd: args.cwd ?? this.defaultCwd,
      abort: new AbortController(),
    };
    this.jobs.set(job.jobId, job);
    if (!info) {
      job.state = "failed";
      job.endedAt = Date.now();
      job.text = `Unknown model "${args.model}". Call list_models to see the available models.`;
    } else {
      const effort = args.effort && info.efforts?.includes(args.effort) ? args.effort : undefined;
      job.sub = { provider: info.provider, model: info.id, effort, task: args.task, context: args.context, cwd: job.cwd, write: job.write };
    }
    this.emit();
    this.pump();
    return { jobId: job.jobId };
  }

  status(jobId: string): JobInfo | undefined {
    const j = this.jobs.get(jobId);
    return j && !j.discarded ? this.info(j) : undefined;
  }

  /** Like status, but "queued" shows as "running" (for the main agent). */
  result(jobId: string): (JobInfo & { state: "running" | "done" | "failed" | "cancelled" }) | undefined {
    const j = this.status(jobId);
    return j && { ...j, state: j.state === "queued" ? "running" : j.state };
  }

  list(): JobInfo[] {
    return [...this.jobs.values()].filter((j) => !j.discarded).map((j) => this.info(j));
  }

  cancel(jobId: string): boolean {
    const j = this.jobs.get(jobId);
    if (!j || j.discarded || FINAL.includes(j.state)) return false;
    if (j.state === "queued") {
      j.state = "cancelled"; // never started, so confirmed immediately
      j.endedAt = Date.now();
    } else {
      j.cancelRequested = true; // "cancelled" only once runSub really ends
      j.abort.abort();
    }
    this.emit();
    return true;
  }

  cancelAll(): void {
    for (const id of this.jobs.keys()) this.cancel(id);
  }

  clear(): void {
    this.cancelAll();
    for (const [id, job] of this.jobs) {
      if (job.state === "running") job.discarded = true;
      else this.jobs.delete(id);
    }
    this.emit();
  }

  private info(j: Job): JobInfo {
    return {
      jobId: j.jobId, model: j.model, modelLabel: j.modelLabel, task: j.task, expected: j.expected, write: j.write,
      state: j.state, cancelRequested: j.cancelRequested, text: j.text, activity: j.activity,
      startedAt: j.startedAt, endedAt: j.endedAt,
    };
  }

  private emit() {
    clearTimeout(this.liveTimer);
    this.liveTimer = undefined;
    for (const fn of this.listeners) fn();
  }

  private emitSoon() {
    this.liveTimer ??= setTimeout(() => this.emit(), LIVE_UPDATE_MS);
  }

  /** Starts queued jobs while there is room; write jobs one at a time per cwd. */
  private pump() {
    const all = [...this.jobs.values()];
    let running = all.filter((j) => j.state === "running").length;
    for (const j of all) {
      if (running >= this.maxParallel) return;
      if (j.state !== "queued") continue;
      if (j.write && all.some((o) => o.state === "running" && o.write && o.cwd === j.cwd)) continue;
      running++;
      void this.run(j);
    }
  }

  private onEvent(j: Job, e: TurnEvent): void {
    if (j.state !== "running") return;
    if (e.type === "text") j.text += e.delta;
    else if (e.type === "tool") j.activity = e.summary;
    else if (e.type === "thinkingStarted") j.activity = "Thinking…";
    else return;
    this.emitSoon();
  }

  private async run(j: Job) {
    j.state = "running";
    j.startedAt = Date.now();
    this.emit();
    try {
      const r = await this.runSub(j.sub!, { signal: j.abort.signal, onEvent: (e) => this.onEvent(j, e) });
      j.text = r.text || j.text;
      if (j.cancelRequested) j.state = "cancelled";
      else if (r.incomplete || r.error) {
        j.state = "failed";
        j.text = r.error ?? (r.text || "Subagent ended incomplete");
      } else j.state = "done";
    } catch (e) {
      j.state = j.cancelRequested ? "cancelled" : "failed";
      j.text = e instanceof Error ? e.message : String(e);
    }
    j.activity = undefined;
    j.endedAt = Date.now();
    if (j.discarded) this.jobs.delete(j.jobId);
    else this.emit();
    this.pump();
  }
}
