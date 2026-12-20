import type { ChatMessage, Handoff, HandoffPart, ProviderId } from "../core/types";
import type { ConversationStore } from "./store";

// Shares of the budget: part of it stays free for the model's answer.
const USABLE_SHARE = 0.7;
const VERBATIM_SHARE = 0.5;
const EXCERPT_SHARE = 0.6; // of what is left after the verbatim messages
const EXCERPT_MAX = 1500;
const VALID_MAX = 300;
const SUMMARY_LINE_MAX = 120;
const PART_GAP = 2; // "\n\n" between parts
const TITLE_RESERVE = 80;

// The user may write German or English, so the heuristics below match both.
/** Hint at earlier content: then originals of superseded messages are loaded again. */
const ORIGINAL_HINT = /urspr[üu]ng|original|vorher|fr[üu]her|alte[rn]?\b|erste[rn]?\b|earlier|previous/i;
const STOPWORDS = new Set(
  "der die das den dem ein eine und oder aber mit für von ist war was wie wir ich du sie nicht auch noch the and for with was what that this".split(" "),
);
const NUMBER_WORDS: Record<string, string> = {
  eins: "1", zwei: "2", drei: "3", vier: "4", fünf: "5", sechs: "6", sieben: "7", acht: "8", neun: "9", zehn: "10",
  one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
};

/** Conservative helper: does the user message look like a correction of an earlier instruction? */
export function detectCorrection(text: string): boolean {
  return [
    /\bnicht\b[^.!?\n]{1,60}\bsondern\b/i,
    /\bstatt\b\s+\S+/i,
    /(?<!\p{L})[äa]nder\w*[^.!?\n]{1,80}\bauf\b/iu,
    /\bcorrection\b|\bkorrektur\b/i,
    /\binstead of\b/i,
    /\bnot\b[^.!?\n]{1,60}\bbut\b[^.!?\n]{1,60}\binstead\b/i,
  ].some((re) => re.test(text));
}

export function buildHandoff(store: ConversationStore, target: ProviderId, userText: string, budgetChars: number, includeFullHistory = false): Handoff {
  const all = store.all();
  const usable = Math.floor(budgetChars * USABLE_SHARE) - TITLE_RESERVE;
  const parts: HandoffPart[] = [];
  let truncated = false;

  // (a) Existing session: only add what came after the cursor.
  const cursor = includeFullHistory ? undefined : store.getSeen(target);
  const cursorIdx = cursor?.sessionId ? all.findIndex((m) => m.id === cursor.lastMessageId) : -1;
  const hasSession = cursorIdx >= 0;
  const list = hasSession ? all.slice(cursorIdx + 1) : all;
  if (list.length === 0) return { text: "", parts, truncated };

  // (c) Newest messages verbatim, backwards up to ~50 % of the budget.
  const verbatimCap = Math.floor(budgetChars * VERBATIM_SHARE);
  let verbatimStart = list.length;
  let verbatimUsed = 0;
  while (verbatimStart > 0) {
    const m = list[verbatimStart - 1];
    const line = m.supersededBy ? supersededLine(m) : formatFull(m);
    if (verbatimUsed + line.length + PART_GAP > verbatimCap) {
      if (verbatimStart === list.length && !m.supersededBy) {
        // The newest message alone exceeds the frame: clip instead of dropping it.
        verbatimStart--;
        verbatimUsed = verbatimCap;
        truncated = true;
        parts.unshift({ kind: hasSession ? "missed" : "verbatim", messageIds: [m.id], text: clip(line, verbatimCap) });
      }
      break;
    }
    verbatimStart--;
    verbatimUsed += line.length + PART_GAP;
    parts.unshift({ kind: hasSession ? "missed" : "verbatim", messageIds: [m.id], text: line });
  }
  const verbatimIds = new Set(parts.flatMap((p) => p.messageIds));
  const older = list.slice(0, verbatimStart);
  let remaining = usable - verbatimUsed;

  const byId = new Map(all.map((m) => [m.id, m] as const));
  const used = new Set(verbatimIds); // (i) every message at most once in full
  const front: HandoffPart[] = [];
  const handled = new Set<string>(); // superseded messages whose marker is already at the front
  const mid: HandoffPart[] = [];

  // (e) Valid decisions first: replacements of superseded messages (also from the verbatim part).
  if (!hasSession) {
    for (const m of list) {
      const repl = m.supersededBy ? byId.get(m.supersededBy) : undefined;
      if (!repl || used.has(repl.id) || remaining <= 0) continue;
      const text = `${supersededLine(m)}. Valid: ${formatFull({ ...repl, text: clip(repl.text, VALID_MAX) })}`;
      if (text.length + PART_GAP > remaining) continue;
      front.push({ kind: "excerpt", messageIds: [repl.id], text });
      used.add(repl.id);
      remaining -= text.length + PART_GAP;
      handled.add(m.id);
    }
  }

  // (f) Load relevant original passages from older messages.
  if (!hasSession && older.length > 0) {
    const wantsOriginal = ORIGINAL_HINT.test(userText);
    const query = tokenize(userText);
    const scored = older
      .filter((m) => !used.has(m.id))
      .map((m) => ({ m, score: score(m, query) + (wantsOriginal && m.supersededBy ? 5 : 0) }))
      .filter((x) => x.score >= (wantsOriginal ? 1 : 2))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    let excerptBudget = Math.floor(Math.max(0, remaining) * EXCERPT_SHARE);
    for (const { m } of scored) {
      const full = `Original passage ${formatFull({ ...m, text: clip(m.text, EXCERPT_MAX) })}`;
      let text = full;
      if (full.length + PART_GAP > excerptBudget) {
        truncated = true;
        if (excerptBudget < 200) continue;
        text = clip(full, excerptBudget);
      }
      mid.push({ kind: "excerpt", messageIds: [m.id], text });
      used.add(m.id);
      excerptBudget -= text.length + PART_GAP;
      remaining -= text.length + PART_GAP;
    }
  }

  // (d) Remaining older messages as an extractive short summary (newest lines get room first).
  const lines: string[] = [];
  const summaryIds: string[] = [];
  let skipped = 0;
  const header = "Summary of earlier messages (excerpts):";
  let room = remaining - header.length - PART_GAP - 40;
  for (let i = older.length - 1; i >= 0; i--) {
    const m = older[i];
    if (handled.has(m.id) || (used.has(m.id) && !m.supersededBy)) continue;
    const line = m.supersededBy ? supersededLine(m) : summaryLine(m);
    if (line.length + 1 > room) { skipped = i + 1; break; }
    room -= line.length + 1;
    lines.unshift(line);
    summaryIds.unshift(m.id);
  }
  if (lines.length > 0 || skipped > 0) {
    if (skipped > 0) lines.unshift(`(… ${skipped} older messages not listed)`);
    parts.unshift({ kind: "summary", messageIds: summaryIds, text: `${header}\n${lines.join("\n")}` });
  }

  const ordered = [...front, ...parts.filter((p) => p.kind === "summary"), ...mid, ...parts.filter((p) => p.kind !== "summary")];
  const title = hasSession
    ? "Messages your session is still missing:"
    : "Conversation so far (other models took part):";
  const text = [title, ...ordered.map((p) => p.text)].join("\n\n");
  return { text, parts: ordered, truncated };
}

function formatFull(m: ChatMessage): string {
  const who = m.role === "user" ? "User" : `Assistant (${m.model})`;
  const flag = m.incomplete ? " [INCOMPLETE – aborted]" : "";
  return `#${m.id} ${who}${flag}: ${m.text}`;
}

function supersededLine(m: ChatMessage): string {
  return `#${m.id} superseded, replaced by #${m.supersededBy}`;
}

function summaryLine(m: ChatMessage): string {
  const first = m.text.trim().split(/(?<=[.!?])\s|\n/)[0] ?? "";
  const who = m.role === "user" ? "User" : "Assistant";
  return `#${m.id} ${who}${m.incomplete ? " [incomplete]" : ""}: ${clip(first, SUMMARY_LINE_MAX)}`;
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** Token -> weight: file names 3, numbers 2, other words 1. */
function tokenize(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const raw of text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? []) {
    const tok = raw.replace(/[._-]+$/, "");
    const word = NUMBER_WORDS[tok] ?? tok;
    if (STOPWORDS.has(word) || (word.length < 3 && !/^\d+$/.test(word))) continue;
    const weight = /\.\w{1,5}$/.test(word) && /[a-z]/.test(word) ? 3 : /^\d+$/.test(word) ? 2 : 1;
    out.set(word, Math.max(out.get(word) ?? 0, weight));
  }
  return out;
}

function score(m: ChatMessage, query: Map<string, number>): number {
  let s = 0;
  const tokens = tokenize(m.text);
  for (const [tok, w] of query) if (tokens.has(tok)) s += w;
  return s;
}
