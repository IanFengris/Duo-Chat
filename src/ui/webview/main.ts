import type { ChatMessage, Mode, ModelInfo, ProviderId } from "../../core/types";
import type { ApprovalView, ChatCommand, ChatEvent, ChatPrefs, ExtToWebview, JobView } from "../protocol";
import {
  ApprovalCard, closeApproval, createApproval, createJob, createMessage, el, insertIntoMessage, isRunning, JobNode,
  markIncomplete, MessageNode, renderAccount, renderBody, renderContextRings, renderHandoff, renderThinking, setStatus, updateJob,
} from "./render";
import { setFileLinker } from "./markdown";
import { effortLabel, latestModels, MODES, PROVIDER_NAMES, rememberModel, send, state } from "./state";

const CHUNK = 50;
/** "/compact" with optional focus instructions for the summary */
const COMPACT_COMMAND = /^\/compact(?:\s+([\s\S]*))?$/i;
const PREVIEW_DELAY_MS = 400;
const PATH_CHECK_DELAY_MS = 150;

function $<T extends HTMLElement>(tag: string, id: string): T {
  const e = document.createElement(tag) as T;
  e.id = id;
  return e;
}

function labeled(text: string, select: HTMLSelectElement): HTMLLabelElement {
  const label = document.createElement("label");
  label.htmlFor = select.id;
  label.textContent = text;
  label.append(select);
  return label;
}

// ---- static layout ----
const modelSelect = $<HTMLSelectElement>("select", "model");
const effortSelect = $<HTMLSelectElement>("select", "effort");
const modeSelect = $<HTMLSelectElement>("select", "mode");
const modelLabelEl = labeled("Model", modelSelect);
const effortLabelEl = labeled("Effort", effortSelect);
const modeLabelEl = labeled("Mode", modeSelect);
effortLabelEl.hidden = true;
const newChatBtn = el("button", "secondary", "New chat");
const tabs = $("nav", "chat-tabs");
tabs.setAttribute("aria-label", "Project chats");
const chatBar = $("div", "chat-bar");
chatBar.append(tabs, newChatBtn);
const top = $("div", "top");
top.append(modelLabelEl, effortLabelEl, modeLabelEl);

const authBox = $("div", "auth");
const accountsList = el("div", "accounts");
const refreshLimitsBtn = el("button", "icon secondary", "↻");
refreshLimitsBtn.title = "Refresh plan limits";
refreshLimitsBtn.setAttribute("aria-label", "Refresh plan limits");
authBox.append(accountsList, refreshLimitsBtn);
const noticeBox = $("div", "notice");
noticeBox.hidden = true;
noticeBox.setAttribute("role", "status");
const log = $("div", "log");
const emptyState = $("p", "empty-state");
emptyState.textContent = "Write a message to start the chat.";

const agentsPanel = $<HTMLDetailsElement>("details", "agents");
const agentsSummary = el("summary");
const agentsList = el("div", "agents-list");
agentsPanel.append(agentsSummary, agentsList);
agentsPanel.hidden = true;
const handoffBox = $("div", "handoff");
const input = document.createElement("textarea");
input.placeholder = "Write a message …";
input.setAttribute("aria-label", "Message");
input.setAttribute("aria-describedby", "input-hint");
const inputHint = $("span", "input-hint");
inputHint.textContent = "Enter sends · Shift+Enter for a new line · /compact shrinks the context";
const contextBtn = $<HTMLButtonElement>("button", "context-ring");
const compactMenu = $("div", "compact-menu");
compactMenu.popover = "auto";
compactMenu.setAttribute("role", "group");
compactMenu.setAttribute("aria-label", "Compact context");
contextBtn.popoverTargetElement = compactMenu;
const sendBtn = el("button", undefined, "Send");
const stopBtn = el("button", "secondary", "Stop");
stopBtn.hidden = true;
const row = $("div", "row");
row.append(inputHint, contextBtn, compactMenu, sendBtn, stopBtn);
const composer = $("div", "composer");
composer.append(input, row);
const footer = $("div", "footer");
footer.append(agentsPanel, handoffBox, composer);
document.getElementById("app")!.append(chatBar, top, authBox, noticeBox, log, footer);

modeSelect.replaceChildren(...MODES.map((m) => new Option(m.label, m.value)));

// ---- DOM node state ----
const messages = new Map<string, MessageNode>();
const approvals = new Map<string, ApprovalCard>();
const jobNodes = new Map<string, JobNode>();
const tabNodes = new Map<string, { wrap: HTMLElement; select: HTMLButtonElement; close: HTMLButtonElement }>();
const tabPrefs = new Map<string, ChatPrefs>();
const drafts = new Map<string, string>();
const historyEnd = document.createComment("end of saved history");
log.append(emptyState, historyEnd);
let renderToken = 0;
let historyEvents: ChatEvent[] | undefined;
let activeChatId: string | undefined;
let shownChatId: string | undefined;
let switching = true;

const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 40;
const scrollDown = () => { log.scrollTop = log.scrollHeight; };

// ---- clickable file paths ----
const pathCache = new Map<string, boolean>();
const pathQueue = new Set<string>();
let pathTimer: number | undefined;
setFileLinker({ known: (p) => pathCache.get(p) });

/** Asks the extension which of the node's path candidates exist; links appear once confirmed. */
function queuePaths(node: MessageNode): void {
  for (const p of node.paths) if (!pathCache.has(p) && !pathQueue.has(p)) pathQueue.add(p);
  if (pathQueue.size && pathTimer === undefined) {
    pathTimer = window.setTimeout(() => {
      pathTimer = undefined;
      const paths = [...pathQueue];
      pathQueue.clear();
      for (const p of paths) pathCache.set(p, false); // until confirmed; avoids asking twice
      send({ type: "checkPaths", paths });
    }, PATH_CHECK_DELAY_MS);
  }
}

function onPaths(existing: string[], missing: string[]): void {
  for (const p of missing) pathCache.set(p, false);
  if (!existing.length) return;
  for (const p of existing) pathCache.set(p, true);
  const found = new Set(existing);
  for (const node of messages.values()) {
    if ([...node.paths].some((p) => found.has(p))) renderBody(node);
  }
}

document.addEventListener("click", (e) => {
  const link = (e.target as Element | null)?.closest<HTMLAnchorElement>("a.file-link");
  if (!link?.dataset.path) return;
  e.preventDefault();
  send({ type: "openFile", path: link.dataset.path, ...(link.dataset.line && { line: Number(link.dataset.line) }) });
});

// ---- models, effort, mode ----
const modelKey = (m: { provider: ProviderId; id: string }) => `${m.provider}|${m.id}`;

function selectedModel(): ModelInfo | undefined {
  return state.models.find((m) => modelKey(m) === modelSelect.value);
}

function currentPrefs(): ChatPrefs {
  return (shownChatId && tabPrefs.get(shownChatId)) || {};
}

function savePrefs(prefs: ChatPrefs): void {
  if (!shownChatId || switching) return;
  const prev = currentPrefs();
  tabPrefs.set(shownChatId, { ...prev, ...prefs, efforts: { ...prev.efforts, ...prefs.efforts } });
  send({ type: "savePrefs", id: shownChatId, prefs });
}

// The model choice is read when sending, never processed on change: switching costs no work.
function renderModels(models: ModelInfo[], keep: string): void {
  const groups = new Map<ProviderId, ModelInfo[]>();
  for (const m of models) groups.set(m.provider, [...(groups.get(m.provider) ?? []), m]);
  const latest = latestModels.flatMap((key) => {
    const model = models.find((m) => modelKey(m) === key);
    return model ? [model] : [];
  });
  const latestGroup = document.createElement("optgroup");
  latestGroup.label = "Latest";
  latestGroup.append(...latest.map((m) => new Option(m.label, modelKey(m))));
  modelSelect.replaceChildren(
    ...(latest.length ? [latestGroup] : []),
    ...[...groups].map(([provider, list]) => {
      const g = document.createElement("optgroup");
      g.label = PROVIDER_NAMES[provider];
      g.append(...list.map((m) => new Option(m.label, modelKey(m))));
      return g;
    }),
  );
  if ([...modelSelect.options].some((option) => option.value === keep)) modelSelect.value = keep;
  renderEfforts();
  renderContext();
}

/** Keep both sessions accessible regardless of the selected model. */
function renderContext(): void {
  compactMenu.hidePopover();
  renderContextRings(contextBtn, selectedModel()?.provider, state.context.usage, {
    compacting: state.context.compacting,
    busy: switching || state.busy,
  });
}

function compact(instructions?: string, target?: ProviderId | "all"): void {
  const model = selectedModel();
  if (switching || state.busy || !model) return;
  sendChat({ type: "compact", model: { provider: model.provider, id: model.id }, target, ...(instructions && { instructions }) });
}

function renderEfforts(): void {
  const model = selectedModel();
  const efforts = model?.efforts ?? [];
  effortLabelEl.hidden = efforts.length === 0;
  if (!model || efforts.length === 0) return effortSelect.replaceChildren();
  const def = model.defaultEffort ? ` (${effortLabel(model.defaultEffort)})` : "";
  effortSelect.replaceChildren(new Option(`Default${def}`, ""), ...efforts.map((e) => new Option(effortLabel(e), e)));
  const wanted = currentPrefs().efforts?.[modelKey(model)] ?? "";
  effortSelect.value = efforts.includes(wanted) ? wanted : "";
}

/** Model to select: what is selected now, else the chat's last used model. */
function wantedModel(): string {
  const pref = currentPrefs().model;
  return modelSelect.value || (pref ? modelKey(pref) : "");
}

// ---- accounts & limits ----
function renderAuth(): void {
  accountsList.replaceChildren(...(Object.keys(PROVIDER_NAMES) as ProviderId[]).map((p) =>
    renderAccount(p, state.auth[p], state.limits[p], state.limitsLoading)));
  refreshLimitsBtn.disabled = state.limitsLoading;
  refreshLimitsBtn.classList.toggle("spinning", state.limitsLoading);
}
setInterval(renderAuth, 60_000); // keep "resets in …" current

// ---- controls ----
function setBusy(busy: boolean): void {
  state.busy = busy;
  updateControls();
}

function updateControls(): void {
  sendBtn.disabled = switching || state.busy || state.models.length === 0;
  stopBtn.hidden = switching || !state.busy;
  newChatBtn.disabled = switching;
  modelSelect.disabled = switching || state.models.length === 0;
  effortSelect.disabled = switching;
  modeSelect.disabled = switching;
  input.disabled = switching;
  for (const t of tabNodes.values()) t.close.disabled = switching;
  renderContext();
}

function sendChat(command: ChatCommand): void {
  if (!switching && shownChatId) send({ type: "chat", id: shownChatId, command });
}

function switchChat(request: { type: "newChat" } | { type: "selectChat"; id: string }): void {
  if (switching) return;
  switching = true;
  clearTimeout(previewTimer);
  updateControls();
  send(request);
}

// ---- tabs ----
function renderTabs(msg: Extract<ExtToWebview, { type: "chats" }>): void {
  const changedChat = activeChatId !== msg.activeId;
  activeChatId = msg.activeId;
  const ids = new Set(msg.tabs.map((t) => t.id));
  for (const [id, node] of tabNodes) {
    if (ids.has(id)) continue;
    node.wrap.remove();
    tabNodes.delete(id);
    tabPrefs.delete(id);
    drafts.delete(id);
  }
  for (const chat of msg.tabs) {
    tabPrefs.set(chat.id, chat.prefs);
    let node = tabNodes.get(chat.id);
    if (!node) {
      const wrap = el("div", "chat-tab");
      const select = el("button", "chat-tab-select");
      select.append(el("span"));
      select.onclick = () => {
        if (shownChatId !== chat.id) switchChat({ type: "selectChat", id: chat.id });
      };
      const close = el("button", "chat-tab-close", "×");
      close.onclick = (e) => {
        e.stopPropagation();
        send({ type: "deleteChat", id: chat.id });
      };
      wrap.append(select, close);
      node = { wrap, select, close };
      tabNodes.set(chat.id, node);
      tabs.append(wrap);
    }
    const status = chat.needsApproval ? "Approval needed" : chat.busy ? "Answer running" : "";
    node.select.firstElementChild!.textContent = chat.title;
    node.select.title = status ? `${chat.title} · ${status}` : chat.title;
    node.select.setAttribute("aria-label", node.select.title);
    node.select.setAttribute("aria-current", chat.id === activeChatId ? "true" : "false");
    node.close.title = `Delete chat "${chat.title}"`;
    node.close.setAttribute("aria-label", node.close.title);
    node.close.disabled = switching;
    node.wrap.dataset.status = chat.needsApproval ? "approval" : chat.busy ? "busy" : "";
    node.wrap.classList.toggle("current", chat.id === activeChatId);
  }
  if (changedChat) tabNodes.get(msg.activeId)?.wrap.scrollIntoView({ block: "nearest", inline: "nearest" });
}

// ---- history & messages ----
/** Builds the history in chunks so that 500 messages do not block the UI. */
function renderHistory(list: ChatMessage[], done: () => void): void {
  const token = ++renderToken;
  historyEvents = list.length > CHUNK ? [] : undefined;
  messages.clear();
  log.replaceChildren(emptyState, historyEnd);
  let i = 0;
  const step = () => {
    if (token !== renderToken) return;
    const frag = document.createDocumentFragment();
    for (const m of list.slice(i, i + CHUNK)) frag.append(addNode(m));
    log.insertBefore(frag, historyEnd);
    i += CHUNK;
    if (i < list.length) requestAnimationFrame(step);
    else {
      done();
      scrollDown();
      const events = historyEvents;
      historyEvents = undefined;
      events?.forEach(applyChatEvent);
    }
  };
  step();
}

function addNode(m: ChatMessage): HTMLElement {
  const node = createMessage(m);
  messages.set(m.id, node);
  queuePaths(node);
  return node.root;
}

// Streaming: collect deltas, redraw only the affected node once per frame.
const dirty = new Set<string>();
const dirtyThinking = new Set<string>();
let frameQueued = false;
function queueUpdate(id: string, thinking = false): void {
  (thinking ? dirtyThinking : dirty).add(id);
  if (!frameQueued) {
    frameQueued = true;
    requestAnimationFrame(flushDirty);
  }
}
function flushDirty(): void {
  frameQueued = false;
  const stick = nearBottom();
  for (const id of dirty) {
    const n = messages.get(id);
    if (n) {
      renderBody(n);
      queuePaths(n);
    }
  }
  for (const id of dirtyThinking) {
    const n = messages.get(id);
    if (n) renderThinking(n);
  }
  dirty.clear();
  dirtyThinking.clear();
  if (stick) scrollDown();
}

// ---- subagents ----
let jobTimer: number | undefined;

function renderJobs(jobs: JobView[]): void {
  for (const j of jobs) {
    let n = jobNodes.get(j.id);
    if (!n) {
      n = createJob();
      jobNodes.set(j.id, n);
      agentsList.append(n.root);
      if (isRunning(j)) agentsPanel.open = true; // show new subagents right away
    }
    updateJob(n, j);
  }
  renderAgentsSummary();
}

function renderAgentsSummary(): void {
  const all = [...jobNodes.values()].flatMap((n) => n.job ? [n.job] : []);
  const running = all.filter(isRunning).length;
  agentsPanel.hidden = all.length === 0;
  agentsSummary.textContent = running
    ? `Subagents · ${running} running${all.length > running ? `, ${all.length - running} finished` : ""}`
    : `Subagents · ${all.length} finished`;
  agentsPanel.classList.toggle("running", running > 0);
  if (running && jobTimer === undefined) {
    jobTimer = window.setInterval(() => {
      for (const n of jobNodes.values()) if (n.job && isRunning(n.job)) updateJob(n, n.job);
      if (![...jobNodes.values()].some((n) => n.job && isRunning(n.job))) {
        clearInterval(jobTimer);
        jobTimer = undefined;
      }
    }, 1000);
  }
}

// ---- approvals ----
function renderApproval(a: ApprovalView): void {
  const chatId = shownChatId!;
  const card = createApproval(a, (allow) => {
    send({ type: "chat", id: chatId, command: { type: "approve", id: a.id, allow } });
  });
  approvals.set(a.id, card);
  const node = a.messageId ? messages.get(a.messageId) : undefined;
  // Under the answer streamed so far; whatever the model writes afterwards appears below the card.
  if (node) insertIntoMessage(node, card.root);
  else log.append(card.root);
  scrollDown();
}

function showNotice(text: string): void {
  noticeBox.textContent = text;
  noticeBox.hidden = !text;
}

// ---- handoff preview (debounced) ----
let previewTimer: number | undefined;
function schedulePreview(): void {
  clearTimeout(previewTimer);
  const text = input.value.trim();
  const model = selectedModel();
  if (!text || !model || COMPACT_COMMAND.test(text)) return renderHandoff(handoffBox, undefined);
  const ref = { provider: model.provider, id: model.id };
  previewTimer = window.setTimeout(() => sendChat({ type: "previewHandoff", text, model: ref }), PREVIEW_DELAY_MS);
}

function submit(): void {
  if (switching || state.busy) return;
  const text = input.value.trim();
  const model = selectedModel();
  if (!text || !model) return;
  const command = COMPACT_COMMAND.exec(text);
  if (command) {
    const focus = command[1]?.trim();
    if (focus?.toLowerCase() === "all") compact(undefined, "all");
    else compact(focus || undefined);
    input.value = "";
    return renderHandoff(handoffBox, undefined);
  }
  const ref = { provider: model.provider, id: model.id };
  const effort = effortSelect.value || undefined;
  savePrefs({ model: ref, mode: state.mode, ...(effort && { efforts: { [modelKey(ref)]: effort } }) });
  rememberModel(modelKey(ref));
  renderModels(state.models, modelKey(ref));
  setBusy(true);
  sendChat({ type: "send", text, model: ref, effort, mode: state.mode });
  input.value = "";
  clearTimeout(previewTimer);
  renderHandoff(handoffBox, undefined);
}

// ---- UI events ----
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
});
input.addEventListener("input", schedulePreview);
modelSelect.addEventListener("change", () => {
  renderEfforts();
  const model = selectedModel();
  if (model) savePrefs({ model: { provider: model.provider, id: model.id } });
  renderContext();
  schedulePreview();
});
effortSelect.addEventListener("change", () => {
  const model = selectedModel();
  if (model) savePrefs({ efforts: { [modelKey(model)]: effortSelect.value } });
});
modeSelect.addEventListener("change", () => {
  state.mode = modeSelect.value as Mode;
  savePrefs({ mode: state.mode });
  sendChat({ type: "setMode", mode: state.mode });
});
sendBtn.onclick = submit;
compactMenu.onbeforetoggle = (event) => {
  if ((event as ToggleEvent).newState !== "open") return;
  const usage = state.context.usage;
  compactMenu.replaceChildren();
  for (const id of ["claude", "codex", "all"] as const) {
    const action = el("button", undefined, id === "all" ? "Compact both" : `Compact ${PROVIDER_NAMES[id]}`);
    if (id === "all") action.disabled = !usage.claude || !usage.codex;
    else {
      const u = usage[id];
      action.disabled = !u;
      const size = !u ? "No session" : u.used !== undefined && u.window
        ? `${Math.min(100, Math.round(u.used / u.window * 100))}%` : "Unknown";
      action.append(el("span", undefined, size));
    }
    action.onclick = () => {
      compactMenu.hidePopover();
      input.focus();
      compact(undefined, id);
    };
    compactMenu.append(action);
  }
};
compactMenu.ontoggle = () => {
  if (compactMenu.matches(":popover-open")) compactMenu.querySelector<HTMLButtonElement>("button:enabled")?.focus();
};
stopBtn.onclick = () => sendChat({ type: "stop" });
newChatBtn.onclick = () => switchChat({ type: "newChat" });
refreshLimitsBtn.onclick = () => send({ type: "refreshLimits" });

// ---- extension events ----
function applyChatEvent(msg: ChatEvent): void {
  switch (msg.type) {
    case "init": {
      state.models = msg.models;
      state.auth = msg.auth;
      state.mode = msg.mode;
      state.context = msg.context;
      modeSelect.value = msg.mode;
      const pref = currentPrefs().model;
      renderModels(msg.models, pref ? modelKey(pref) : "");
      renderAuth();
      setBusy(msg.busy);
      showNotice(msg.notice);
      clearTimeout(previewTimer);
      renderHandoff(handoffBox, undefined);
      approvals.clear();
      jobNodes.clear();
      agentsList.replaceChildren();
      clearInterval(jobTimer);
      jobTimer = undefined;
      renderJobs(msg.jobs);
      renderHistory(msg.messages, () => {
        msg.approvals.forEach(renderApproval);
        const a = msg.activity;
        const node = a && messages.get(a.id);
        if (node) setStatus(node, a.text, a.thinking);
      });
      schedulePreview();
      break;
    }
    case "models":
      state.models = msg.models;
      renderModels(msg.models, wantedModel());
      state.auth = msg.auth;
      renderAuth();
      updateControls();
      schedulePreview();
      break;
    case "messageAdded": {
      const stick = nearBottom();
      log.append(addNode(msg.message));
      if (stick) scrollDown();
      break;
    }
    case "messageDelta": {
      const n = messages.get(msg.id);
      if (n) {
        n.text += msg.delta;
        queueUpdate(msg.id);
      }
      break;
    }
    case "thinkingDelta": {
      const n = messages.get(msg.id);
      if (n) {
        n.thinking += msg.delta;
        queueUpdate(msg.id, true);
      }
      break;
    }
    case "activity": {
      const n = messages.get(msg.id);
      if (n) setStatus(n, msg.text, msg.thinking);
      break;
    }
    case "messageDone": {
      const n = messages.get(msg.id);
      if (n) {
        setStatus(n, "", false);
        if (n.text !== msg.text) {
          n.text = msg.text;
          queueUpdate(msg.id);
        }
        markIncomplete(n, msg.incomplete);
      }
      break;
    }
    case "approvalRequest":
      renderApproval(msg);
      break;
    case "approvalClosed": {
      const card = approvals.get(msg.id);
      if (card) closeApproval(card, msg.label);
      break;
    }
    case "jobs":
      renderJobs(msg.jobs);
      break;
    case "handoffPreview":
      renderHandoff(handoffBox, msg.handoff);
      break;
    case "busy":
      setBusy(msg.busy);
      break;
    case "notice":
      showNotice(msg.text);
      break;
    case "context":
      state.context = msg.context;
      renderContext();
      break;
  }
}

window.addEventListener("message", (e: MessageEvent<ExtToWebview>) => {
  const msg = e.data;
  if (msg.type === "chats") return renderTabs(msg);
  if (msg.type === "limits") {
    state.limits = msg.limits;
    state.limitsLoading = msg.loading;
    return renderAuth();
  }
  if (msg.type === "paths") return onPaths(msg.existing, msg.missing);
  if (msg.event.type === "restoreDraft") {
    const current = msg.id === shownChatId;
    const draft = current ? input.value : drafts.get(msg.id);
    const restored = draft ? msg.event.text + "\n\n" + draft : msg.event.text;
    if (current) {
      input.value = restored;
      schedulePreview();
    } else if (tabNodes.has(msg.id)) drafts.set(msg.id, restored);
    return;
  }
  if (msg.id !== activeChatId) return;
  if (msg.event.type === "init") {
    if (shownChatId && tabNodes.has(shownChatId)) drafts.set(shownChatId, input.value);
    shownChatId = msg.id;
    input.value = drafts.get(msg.id) ?? "";
    switching = false;
  } else if (historyEvents) {
    historyEvents.push(msg.event);
    return;
  }
  applyChatEvent(msg.event);
});

updateControls();
send({ type: "ready" });
