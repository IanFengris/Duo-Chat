import { ClaudeProvider } from "../src/providers/claude";

async function main() {
  const p = new ClaudeProvider();
  console.log("auth:", await p.checkAuth());
  const models = await p.listModels();
  console.log("models:", models.map((m) => `${m.id} (${m.label})`));
  const res = await p.runTurn({
    prompt: "Reply only: ok", model: models[0]?.id ?? "sonnet", mode: "chat", cwd: process.cwd(),
    agentLabel: "smoke", approve: async () => false, signal: new AbortController().signal,
    onEvent: (e) => console.log("event:", JSON.stringify(e)),
  });
  console.log("result:", res);
  p.dispose();
}
main().catch((e) => { console.error(e); process.exit(1); });
