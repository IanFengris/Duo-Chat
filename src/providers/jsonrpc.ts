// Small JSON-RPC client (one JSON message per line) over streams, e.g. the stdio of a child process.
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

type Id = number | string;
interface Message {
  id?: Id;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

export type NotificationHandler = (method: string, params: any) => void;
/** Answer to a server request; a thrown error is returned as a JSON-RPC error. */
export type RequestHandler = (method: string, params: any) => Promise<unknown>;

export class JsonRpcClient {
  private nextId = 1;
  private pending = new Map<Id, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  onNotification: NotificationHandler = () => {};
  onRequest: RequestHandler = async () => {
    throw new Error("not supported");
  };

  constructor(private readonly out: Writable, input: Readable) {
    createInterface({ input }).on("line", (line) => this.handleLine(line));
    input.on("close", () => this.rejectAll(new Error("connection closed")));
  }

  request<T = any>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send({ method, params });
  }

  rejectAll(err: Error): void {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private send(msg: Message): void {
    if (this.out.writable) this.out.write(JSON.stringify(msg) + "\n");
  }

  private handleLine(line: string): void {
    let msg: Message;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // ignore non-JSON lines (logs)
    }
    if (msg.method !== undefined && msg.id !== undefined) void this.answerRequest(msg);
    else if (msg.method !== undefined) this.onNotification(msg.method, msg.params);
    else if (msg.id !== undefined) this.settle(msg);
  }

  private settle(msg: Message): void {
    const p = this.pending.get(msg.id!);
    if (!p) return;
    this.pending.delete(msg.id!);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  }

  private async answerRequest(msg: Message): Promise<void> {
    try {
      const result = await this.onRequest(msg.method!, msg.params);
      this.send({ id: msg.id, result: result ?? {} });
    } catch (e) {
      this.send({ id: msg.id, error: { code: -32601, message: String((e as Error).message ?? e) } });
    }
  }
}
