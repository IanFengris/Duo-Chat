import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ConversationStore } from "../src/context/store";
import { buildHandoff, detectCorrection } from "../src/context/handoff";
import type { ChatMessage, ProviderId } from "../src/core/types";

let n = 0;
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "duo-")), "chat.json");

function msg(role: "user" | "assistant", provider: ProviderId, text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: `m${++n}`, role, text, provider, model: provider === "claude" ? "opus" : "gpt", ts: n, ...extra };
}

/** CSV scenario (German user text): comma wish, correction to tab, then many filler messages. */
function csvChat(file: string, fillers = 200) {
  const store = new ConversationStore(file);
  const comma = msg("user", "claude", "Meine Idee: der CSV-Export soll Komma als Trennzeichen nutzen.");
  const ack = msg("assistant", "claude", "Verstanden, ich nutze Komma im Export.");
  const tab = msg("user", "claude", "Korrektur: nicht Komma sondern Tabulator als Trennzeichen im Export.");
  for (const m of [comma, ack, tab]) store.add(m);
  store.markSuperseded(comma.id, tab.id);
  for (let i = 0; i < fillers; i++) {
    store.add(msg(i % 2 ? "assistant" : "user", "claude", `Füllnachricht ${i} über Logging und Tests. Noch ein Satz.`));
  }
  return { store, comma, tab };
}

test("detectCorrection is conservative", () => {
  assert.ok(detectCorrection("nicht Komma sondern Tabulator"));
  assert.ok(detectCorrection("Ändere das Trennzeichen auf Tab"));
  assert.ok(!detectCorrection("Bitte erkläre mir den Export"));
});

test("CSV: valid tab instruction comes first, original verbatim on request", () => {
  const { store, comma, tab } = csvChat(tmpFile());
  const h = buildHandoff(store, "codex", "Prüfe den Export", 6000);
  assert.ok(h.text.includes("Tabulator"));
  assert.equal(h.parts[0].messageIds[0], tab.id);
  assert.ok(h.text.includes(`#${comma.id} superseded, replaced by #${tab.id}`));
  assert.ok(!h.text.includes("Komma als Trennzeichen nutzen"));

  const q = buildHandoff(store, "codex", "Was war die ursprüngliche Idee?", 6000);
  assert.ok(q.parts.some((p) => p.kind === "excerpt" && p.messageIds[0] === comma.id && p.text.includes("Komma als Trennzeichen nutzen")));
});

test("budget is kept, no duplicate messages, truncated when the budget is too small", () => {
  const { store } = csvChat(tmpFile());
  for (const budget of [1500, 6000, 20000]) {
    const h = buildHandoff(store, "codex", "Was war die ursprüngliche Idee?", budget);
    assert.ok(h.text.length <= budget * 0.7, `${h.text.length} > 70% von ${budget}`);
    const verbatimIds = h.parts.filter((p) => p.kind !== "summary").flatMap((p) => p.messageIds);
    assert.equal(new Set(verbatimIds).size, verbatimIds.length);
  }
  assert.equal(buildHandoff(store, "codex", "Was war die ursprüngliche Idee?", 600).truncated, true);
});

test("Opus → GPT → Opus: only messages in between are caught up", () => {
  const store = new ConversationStore(tmpFile());
  const u1 = msg("user", "claude", "Entwirf drei Schritte für den Export.");
  const a1 = msg("assistant", "claude", "Schritt 1 Daten lesen, Schritt 2 Tabulator schreiben, Schritt 3 testen.");
  [u1, a1].forEach((m) => store.add(m));
  store.markSeen("claude", a1.id, "s-claude");

  const u2 = msg("user", "codex", "Prüfe Schritt zwei");
  const a2 = msg("assistant", "codex", "Einwand: Schritt 2 braucht Escaping.");
  const broken = msg("assistant", "codex", "Zweiter Einwand: halbe Antw", { incomplete: true });
  [u2, a2, broken].forEach((m) => store.add(m));
  store.markSeen("codex", broken.id, "s-codex");

  const h = buildHandoff(store, "claude", "Welche Einwände übernimmst du?", 8000);
  assert.deepEqual(h.parts.flatMap((p) => p.messageIds), [u2.id, a2.id, broken.id]);
  assert.ok(h.parts.every((p) => p.kind === "missed"));
  assert.ok(h.text.includes("INCOMPLETE"));
  assert.ok(!h.text.includes("Entwirf drei Schritte"));

  // session lost (no sessionId) -> full history
  store.markSeen("claude", a1.id);
  assert.ok(buildHandoff(store, "claude", "Hallo", 8000).text.includes("Entwirf drei Schritte"));
});

test("restart: store loads messages, corrections and cursors", () => {
  const file = tmpFile();
  const { store, comma, tab } = csvChat(file, 5);
  store.markSeen("codex", tab.id, "s1");
  const again = new ConversationStore(file);
  assert.equal(again.all().length, store.all().length);
  assert.equal(again.all().find((m) => m.id === comma.id)?.supersededBy, tab.id);
  assert.deepEqual(again.getSeen("codex"), { lastMessageId: tab.id, sessionId: "s1" });
  again.update(tab.id, { incomplete: true });
  assert.equal(new ConversationStore(file).all().find((m) => m.id === tab.id)?.incomplete, true);
  again.clear();
  assert.equal(new ConversationStore(file).all().length, 0);
});

test("performance: handoff with 500 messages < 50 ms", () => {
  const { store } = csvChat(tmpFile(), 497);
  buildHandoff(store, "codex", "warmup", 8000);
  const t = performance.now();
  buildHandoff(store, "codex", "Was war die ursprüngliche Idee mit export.csv?", 8000);
  const ms = performance.now() - t;
  assert.ok(ms < 50, `${ms} ms`);
});
