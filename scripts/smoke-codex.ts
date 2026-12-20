// Real test against the local Codex: npx tsx scripts/smoke-codex.ts
import { CodexProvider } from "../src/providers/codex";

async function main() {
  const codex = new CodexProvider();
  try {
    const auth = await codex.checkAuth();
    console.log("auth:", auth);
    if (!auth.ok) return console.log("Not signed in – skipping the rest.");
    const models = await codex.listModels();
    console.log("models:", models.map((m) => m.id).join(", "));
    const res = await codex.runTurn({
      prompt: "Reply only: ok", model: models[0].id, mode: "chat", cwd: process.cwd(), agentLabel: "smoke",
      approve: async () => false, signal: new AbortController().signal,
      onEvent: (e) => e.type !== "text" && console.log("event:", e),
    });
    console.log("result:", res);
  } finally {
    codex.dispose();
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
