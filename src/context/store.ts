import * as fs from "node:fs";
import * as path from "node:path";
import type { ChatMessage, ContextUsage, ProviderId } from "../core/types";

/** How far a provider already knows the history (its session contains everything up to lastMessageId). */
export interface SeenCursor {
  lastMessageId: string;
  sessionId?: string;
  /** How full the session's context window is (only with a session) */
  context?: ContextUsage;
}

interface Persisted {
  messages: ChatMessage[];
  seen: Partial<Record<ProviderId, SeenCursor>>;
}

export function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Local history of one chat. Every change is written atomically right away
 * (shortcut: whole file per change; while streaming only update at turn end/throttled).
 */
export class ConversationStore {
  private messages: ChatMessage[] = [];
  private seen: Persisted["seen"] = {};

  constructor(private readonly file?: string) {
    this.load();
  }

  add(msg: ChatMessage): void {
    if (this.messages.some((m) => m.id === msg.id)) return; // no duplicates
    this.messages.push({ ...msg });
    this.save();
  }

  update(id: string, patch: Partial<Omit<ChatMessage, "id">>): void {
    const m = this.messages.find((x) => x.id === id);
    if (!m) return;
    Object.assign(m, patch);
    this.save();
  }

  all(): readonly ChatMessage[] {
    return this.messages;
  }

  clear(): void {
    this.messages = [];
    this.seen = {};
    this.save();
  }

  markSeen(provider: ProviderId, lastMessageId: string, sessionId?: string, context?: ContextUsage): void {
    this.seen[provider] = { lastMessageId, sessionId, ...(sessionId && context && { context }) };
    this.save();
  }

  getSeen(provider: ProviderId): SeenCursor | undefined {
    const cursor = this.seen[provider];
    return this.messages.some((m) => m.id === cursor?.lastMessageId) ? cursor : undefined;
  }

  /** Marks oldId as superseded by newId. */
  markSuperseded(oldId: string, newId: string): void {
    this.update(oldId, { supersededBy: newId });
  }

  private load(): void {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8")) as Persisted;
      this.messages = Array.isArray(data.messages) ? data.messages : [];
      this.seen = data.seen ?? {};
    } catch {
      // Do not overwrite a broken file; move it aside.
      fs.renameSync(this.file, `${this.file}.corrupt`);
    }
  }

  private save(): void {
    if (!this.file) return;
    writeJson(this.file, { messages: this.messages, seen: this.seen } satisfies Persisted);
  }
}
