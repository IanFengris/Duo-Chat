import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ConversationStore, writeJson } from "../context/store";
import type { Mode, PlanLimits, Provider, ProviderId } from "../core/types";
import type { ChatEvent, ChatPrefs, ExtToWebview, ProviderCatalog, WebviewToExt } from "../ui/protocol";
import { ChatController, readProviderCatalog } from "./controller";

interface SavedChat {
  id: string;
  title?: string;
  prefs?: ChatPrefs;
}

interface ChatIndex {
  activeId: string;
  chats: SavedChat[];
}

const LEGACY_CHAT = "legacy";
const CHAT_FILE = /^chat-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;
const MODES: Mode[] = ["chat", "plan", "edit", "auto"];
/** Limits younger than this are shown from cache when the view opens. */
const LIMITS_MAX_AGE_MS = 60_000;
/** Wait a moment after a turn so the provider has booked the usage. */
const LIMITS_AFTER_TURN_MS = 3_000;
/** Background refresh of the limits while the view is visible. */
export const LIMITS_POLL_MS = 30_000;
const MAX_PATH_CHECKS = 200;

function chatTitle(text: string | undefined): string | undefined {
  const line = text?.trim().replace(/\s+/g, " ");
  return line && line.length > 48 ? `${line.slice(0, 47)}…` : line;
}

/** Keeps only well-formed preference fields (the index file may be edited by hand). */
function cleanPrefs(p: unknown): ChatPrefs {
  const prefs = (p && typeof p === "object" ? p : {}) as ChatPrefs;
  const out: ChatPrefs = {};
  const m = prefs.model;
  if (m && (m.provider === "claude" || m.provider === "codex") && typeof m.id === "string") out.model = { provider: m.provider, id: m.id };
  if (prefs.efforts && typeof prefs.efforts === "object") {
    out.efforts = Object.fromEntries(Object.entries(prefs.efforts).filter(([, v]) => typeof v === "string"));
  }
  if (MODES.includes(prefs.mode as Mode)) out.mode = prefs.mode;
  return out;
}

/** Manages the chats of a workspace. Every chat keeps its own controller. */
export class ProjectChats {
  private readonly controllers = new Map<string, ChatController>();
  private readonly indexFile?: string;
  private index: ChatIndex;
  private catalog?: Promise<ProviderCatalog>;
  private limits: Partial<Record<ProviderId, PlanLimits>> = {};
  private limitsAt = 0;
  private limitsLoading?: Promise<void>;
  private limitsTimer?: ReturnType<typeof setTimeout>;
  private limitsPoll?: ReturnType<typeof setInterval>;

  constructor(
    private readonly ui: { post(msg: ExtToWebview): void },
    private readonly providers: Record<ProviderId, Provider>,
    private readonly cwd: string,
    private readonly storage?: string,
  ) {
    this.indexFile = storage && path.join(storage, "chats.json");
    this.index = this.loadIndex();
  }

  handle(msg: WebviewToExt): void {
    switch (msg.type) {
      case "ready":
        this.postLimits();
        if (Date.now() - this.limitsAt > LIMITS_MAX_AGE_MS) void this.refreshLimits();
        return this.showActive();
      case "newChat": {
        const id = randomUUID();
        // A new chat starts with the settings of the chat it was opened from.
        const prefs = this.index.chats.find((chat) => chat.id === this.index.activeId)?.prefs;
        this.setIndex({ activeId: id, chats: [...this.index.chats, { id, ...(prefs && { prefs }) }] });
        return this.showActive();
      }
      case "selectChat":
        if (!this.index.chats.some((chat) => chat.id === msg.id)) return;
        if (msg.id !== this.index.activeId) this.setIndex({ ...this.index, activeId: msg.id });
        return this.showActive();
      case "deleteChat": return this.deleteChat(msg.id);
      case "savePrefs": return this.savePrefs(msg.id, msg.prefs);
      case "refreshLimits": return void this.refreshLimits();
      case "checkPaths": return this.checkPaths(msg.paths);
      case "openFile": return; // needs VS Code; handled in extension.ts
      case "chat": return this.controllers.get(msg.id)?.handle(msg.command);
    }
  }

  stopActive(): void { this.controllers.get(this.index.activeId)?.handle({ type: "stop" }); }

  /** Absolute path of an existing file inside or relative to the project, else undefined. */
  resolveFile(p: string): string | undefined {
    const raw = p.trim().replace(/^file:\/\/\/?/i, "");
    if (!raw || raw.length > 1000) return undefined;
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { /* keep raw */ }
    const full = path.resolve(this.cwd, decoded);
    try {
      return fs.statSync(full).isFile() ? full : undefined;
    } catch {
      return undefined;
    }
  }

  chatTitle(id: string): string | undefined {
    const i = this.index.chats.findIndex((chat) => chat.id === id);
    return i < 0 ? undefined : this.index.chats[i].title || `Chat ${i + 1}`;
  }

  /** Polls the plan limits every 30 seconds, but only while the view can be seen. */
  setVisible(visible: boolean): void {
    clearInterval(this.limitsPoll);
    this.limitsPoll = undefined;
    if (!visible) return;
    this.limitsPoll = setInterval(() => void this.refreshLimits({ quiet: true }), LIMITS_POLL_MS);
    if (this.limitsAt && Date.now() - this.limitsAt > LIMITS_POLL_MS) void this.refreshLimits({ quiet: true });
  }

  dispose(): void {
    clearTimeout(this.limitsTimer);
    clearInterval(this.limitsPoll);
    for (const controller of this.controllers.values()) controller.dispose();
    this.controllers.clear();
    for (const provider of Object.values(this.providers)) provider.dispose();
  }

  private showActive(): void {
    const id = this.index.activeId;
    let controller = this.controllers.get(id);
    if (!controller) {
      const mode = this.index.chats.find((chat) => chat.id === id)?.prefs?.mode;
      controller = new ChatController({ post: (event) => this.onChatEvent(id, event) },
        this.providers, this.openStore(id), this.cwd, { mode });
      this.controllers.set(id, controller);
      this.catalog ??= readProviderCatalog(this.providers);
      void controller.start(this.catalog).catch((e) => {
        this.onChatEvent(id, { type: "notice", text: `Chat could not be started: ${e}` });
      });
    }
    this.postTabs();
    controller.show();
  }

  private deleteChat(id: string): void {
    const pos = this.index.chats.findIndex((chat) => chat.id === id);
    if (pos < 0) return;
    this.controllers.get(id)?.dispose();
    this.controllers.delete(id);
    let chats = this.index.chats.filter((chat) => chat.id !== id);
    let activeId = this.index.activeId;
    if (chats.length === 0) {
      chats = [{ id: randomUUID(), ...(this.index.chats[pos].prefs && { prefs: this.index.chats[pos].prefs }) }];
    }
    if (activeId === id) activeId = chats[Math.min(pos, chats.length - 1)].id;
    this.setIndex({ activeId, chats });
    if (this.storage) {
      const file = path.join(this.storage, id === LEGACY_CHAT ? "chat.json" : `chat-${id}.json`);
      fs.rmSync(file, { force: true });
    }
    this.showActive();
  }

  private savePrefs(id: string, prefs: ChatPrefs): void {
    const chat = this.index.chats.find((c) => c.id === id);
    if (!chat) return;
    const next = cleanPrefs({ ...chat.prefs, ...prefs, efforts: { ...chat.prefs?.efforts, ...prefs.efforts } });
    if (JSON.stringify(next) === JSON.stringify(chat.prefs ?? {})) return;
    this.setIndex({ ...this.index, chats: this.index.chats.map((c) => c.id === id ? { ...c, prefs: next } : c) });
  }

  private checkPaths(paths: string[]): void {
    const existing: string[] = [];
    const missing: string[] = [];
    for (const p of paths.slice(0, MAX_PATH_CHECKS)) (this.resolveFile(p) ? existing : missing).push(p);
    this.ui.post({ type: "paths", existing, missing });
  }

  // --- plan limits ----------------------------------------------------------

  /**
   * Reloads the plan limits. A quiet refresh (the 30 s poll) shows no loading
   * spinner and keeps the last good values of a provider whose read fails.
   */
  refreshLimits({ quiet = false } = {}): Promise<void> {
    clearTimeout(this.limitsTimer);
    this.limitsLoading ??= (async () => {
      if (!quiet) this.postLimits(true);
      const ids = Object.keys(this.providers) as ProviderId[];
      const results = await Promise.all(ids.map(async (id): Promise<PlanLimits | undefined> => {
        const provider = this.providers[id];
        if (!provider.readLimits) return undefined;
        try {
          return await provider.readLimits();
        } catch (e) {
          if (quiet && this.limits[id]?.windows.length) return this.limits[id];
          return { windows: [], note: `Could not load limits: ${e instanceof Error ? e.message : e}` };
        }
      }));
      this.limits = Object.fromEntries(ids.flatMap((id, i) => results[i] ? [[id, results[i]]] : []));
      this.limitsAt = Date.now();
    })().finally(() => {
      this.limitsLoading = undefined;
      this.postLimits();
    });
    return this.limitsLoading;
  }

  private postLimits(loading = !!this.limitsLoading): void {
    this.ui.post({ type: "limits", limits: this.limits, loading });
  }

  private onChatEvent(id: string, event: ChatEvent): void {
    if (id === this.index.activeId || event.type === "restoreDraft") this.ui.post({ type: "chat", id, event });
    if (event.type === "messageAdded" && event.message.role === "user") {
      const current = this.index.chats.find((chat) => chat.id === id);
      if (current && !current.title) {
        const title = chatTitle(event.message.text);
        this.setIndex({
          ...this.index,
          chats: this.index.chats.map((chat) => chat.id === id ? { ...chat, title } : chat),
        });
        this.postTabs();
      }
    }
    if (event.type === "busy" && !event.busy && Date.now() - this.limitsAt > 1000) {
      clearTimeout(this.limitsTimer);
      this.limitsTimer = setTimeout(() => void this.refreshLimits(), LIMITS_AFTER_TURN_MS);
    }
    if (event.type === "busy" || event.type === "approvalRequest" || event.type === "approvalClosed") this.postTabs();
  }

  private postTabs(): void {
    this.ui.post({
      type: "chats", activeId: this.index.activeId,
      tabs: this.index.chats.map(({ id, title, prefs }, i) => {
        const controller = this.controllers.get(id);
        return { id, title: title || `Chat ${i + 1}`, busy: controller?.busy ?? false,
          needsApproval: controller?.needsApproval ?? false, prefs: prefs ?? {} };
      }),
    });
  }

  private openStore(id: string): ConversationStore {
    const name = id === LEGACY_CHAT ? "chat.json" : `chat-${id}.json`;
    return new ConversationStore(this.storage && path.join(this.storage, name));
  }

  private loadIndex(): ChatIndex {
    if (this.indexFile && fs.existsSync(this.indexFile)) {
      const contents = fs.readFileSync(this.indexFile, "utf8");
      try {
        const index = JSON.parse(contents) as ChatIndex | null;
        if (Array.isArray(index?.chats) && index.chats.every((chat) => chat &&
            (chat.id === LEGACY_CHAT || CHAT_FILE.test(`chat-${chat.id}.json`))) &&
            index.chats.some((chat) => chat.id === index.activeId)) {
          return { activeId: index.activeId, chats: index.chats.map((chat) => ({ ...chat, prefs: cleanPrefs(chat.prefs) })) };
        }
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
      }
      fs.renameSync(this.indexFile, `${this.indexFile}.corrupt-${Date.now()}`);
    }
    const ids = [LEGACY_CHAT];
    if (this.storage && fs.existsSync(this.storage)) {
      for (const name of fs.readdirSync(this.storage)) {
        const match = CHAT_FILE.exec(name);
        if (match) ids.push(match[1]);
      }
    }
    const chats = ids.map((id) => ({
      id, title: chatTitle(this.openStore(id).all().find((msg) => msg.role === "user")?.text),
    }));
    return { activeId: chats.at(-1)!.id, chats };
  }

  private setIndex(index: ChatIndex): void {
    if (this.indexFile) writeJson(this.indexFile, index);
    this.index = index;
  }
}
