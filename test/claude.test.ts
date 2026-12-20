import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { isInside, makeCanUseTool, optionsForMode, type ModeContext } from "../src/providers/claude";

const cwd = path.resolve("proj");
const calls: string[] = [];
const ctx = (mode: ModeContext["mode"], ok = true): ModeContext => ({
  mode, cwd, agentLabel: "T", approve: async (r) => { calls.push(r.kind); return ok; },
});
const opts = { signal: new AbortController().signal, toolUseID: "t", requestId: "r" };
const run = async (f: ReturnType<typeof makeCanUseTool>, tool: string, input: Record<string, unknown>, extra: object = {}) =>
  (await f(tool, input, { ...opts, ...extra }))?.behavior;

test("mode mapping", () => {
  assert.deepEqual(optionsForMode(ctx("chat")), { tools: [] });
  assert.equal(optionsForMode(ctx("plan")).permissionMode, "plan");
  assert.equal(optionsForMode(ctx("edit")).permissionMode, "default");
  assert.equal(optionsForMode(ctx("auto")).permissionMode, "acceptEdits");
});

test("isInside", () => {
  assert.ok(isInside(cwd, "a/b.ts"));
  assert.ok(!isInside(cwd, "../x"));
  assert.ok(!isInside(cwd, path.resolve("other", "x")));
});

test("edit: asks, denies, blocks paths outside", async () => {
  assert.equal(await run(makeCanUseTool(ctx("edit", false)), "Write", { file_path: "a.ts" }), "deny");
  const allow = makeCanUseTool(ctx("edit"));
  assert.equal(await run(allow, "Bash", { command: "ls" }), "allow");
  assert.equal(calls.at(-1), "command");
  calls.length = 0;
  assert.equal(await run(allow, "Write", { file_path: "../evil" }), "deny");
  assert.equal(calls.length, 0); // not even asked
});

test("auto: allows without asking, only inside cwd", async () => {
  const f = makeCanUseTool(ctx("auto"));
  assert.equal(await run(f, "Edit", { file_path: "a.ts" }), "allow");
  assert.equal(await run(f, "Bash", { command: "ls" }, { blockedPath: path.resolve("other") }), "deny");
  assert.equal(calls.length, 0);
});
