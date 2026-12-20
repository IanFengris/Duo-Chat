import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { ModelInfo } from "../core/types";
import type { JobManager } from "./jobs";

const reply = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  isError,
});

function buildServer(jobs: JobManager, listModels: () => ModelInfo[] | Promise<ModelInfo[]>, canStart: () => boolean): McpServer {
  const s = new McpServer({ name: "duo-delegate", version: "0.2.0" });
  const jobId = { jobId: z.string() };
  const unknown = () => reply({ error: "Unknown jobId" }, true);

  s.registerTool(
    "delegate_start",
    {
      description: "Starts a subtask on another model (a subagent). Returns a jobId immediately.",
      inputSchema: {
        model: z.string().describe("Model id from list_models"),
        task: z.string(),
        context: z.string().describe("Everything the subagent needs to know"),
        expected: z.string().describe("Expected result"),
        write: z.boolean().optional().describe("true if the task changes files"),
        effort: z.string().optional().describe("Reasoning effort, one of the model's efforts from list_models; omit for the default"),
      },
    },
    async (a) => canStart() ? reply(jobs.start(a)) : reply({ error: "No active main task" }, true),
  );
  s.registerTool("delegate_status", { description: "Status of a subtask", inputSchema: jobId }, async ({ jobId }) => {
    const j = jobs.result(jobId);
    return j ? reply({ state: j.state, cancelRequested: j.cancelRequested }) : unknown();
  });
  s.registerTool("delegate_result", { description: "Result of a subtask (state running = not finished yet)", inputSchema: jobId }, async ({ jobId }) => {
    const j = jobs.result(jobId);
    return j ? reply({ state: j.state, text: j.text }) : unknown();
  });
  s.registerTool("delegate_cancel", { description: "Cancels a subtask", inputSchema: jobId }, async ({ jobId }) => {
    return jobs.cancel(jobId) ? reply({ cancelRequested: true }) : reply({ error: "Unknown or already finished" }, true);
  });
  s.registerTool("list_models", { description: "Models available for delegation, with their effort levels" }, async () => reply(await listModels()));
  return s;
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

export async function startDelegateServer(
  jobs: JobManager,
  listModels: () => ModelInfo[] | Promise<ModelInfo[]>,
  activeSignal?: () => AbortSignal | undefined,
): Promise<{ url: string; token: string; close(): Promise<void> }> {
  const token = randomBytes(24).toString("hex");
  const path = `/mcp/${token}`;

  const server = http.createServer(async (req, res) => {
    // The token is part of the path because clients only get a URL.
    if (req.url?.split("?")[0] !== path) {
      res.writeHead(404).end();
      return;
    }
    try {
      // Stateless: fresh server + transport per request.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const owner = activeSignal?.();
      const mcp = buildServer(jobs, listModels, () =>
        !activeSignal || (!!owner && !owner.aborted && activeSignal() === owner),
      );
      res.on("close", () => void transport.close().then(() => mcp.close()));
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.method === "POST" ? await readBody(req) : undefined);
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
    }
  });

  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}${path}`,
    token,
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
}
