import { spawn, type FileSink, type Subprocess } from "bun";

import type { JsonRpcNotification, JsonRpcResponse, SessionEvent, SubmitTurnInput } from "./types.ts";
import {
  codexLifecycleWorkEvent,
  codexToolCallWorkEvent,
  isCodexThreadStartResponse,
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
  isRecord,
  normalizeCodexTokenUsage,
  stringValue,
} from "./utils.ts";

export class CodexAppServerSession {
  private readonly proc: Subprocess<"pipe", "pipe", "pipe">;
  private readonly writer: FileSink;
  private readonly reader;
  private readonly pending = new Map<number, (value: JsonRpcResponse) => void>();
  private readonly textDecoder = new TextDecoder();
  private readonly onEvent: (event: SessionEvent) => void;
  private nextId = 1;
  private remainder = "";
  private stopped = false;
  private threadId: string | null = null;
  private readLoop: Promise<void>;

  private constructor(
    proc: Subprocess<"pipe", "pipe", "pipe">,
    onEvent: (event: SessionEvent) => void,
  ) {
    this.proc = proc;
    this.writer = proc.stdin;
    this.reader = proc.stdout.getReader();
    this.onEvent = onEvent;
    this.readLoop = this.read();
    new Response(proc.stderr).text().catch(() => "");
  }

  static async start(
    cwd: string,
    onEvent: (event: SessionEvent) => void,
  ): Promise<CodexAppServerSession> {
    const proc = spawn(["codex", "app-server"], {
      cwd,
      env: process.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const session = new CodexAppServerSession(proc, onEvent);
    await session.request("initialize", {
      clientInfo: {
        name: "mucode_tui",
        title: "Mucode TUI",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
      },
    });
    await session.notify("initialized");
    onEvent({ type: "status", status: "ready", message: "Codex session ready" });
    return session;
  }

  async sendTurn(input: SubmitTurnInput): Promise<void> {
    input.onEvent({ type: "status", status: "running", message: "Running Codex turn" });

    if (!this.threadId) {
      const response = await this.request("thread/start", {
        cwd: input.cwd,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        model: input.model,
      });
      if (!isCodexThreadStartResponse(response)) {
        throw new Error("Codex thread/start returned an unexpected response.");
      }
      this.threadId = response.thread.id;
    }

    const effort = input.options.reasoningEffort;
    const prompt =
      input.mode === "plan"
        ? `Plan mode: propose a concise implementation plan only. Do not edit files yet.\n\n${input.prompt}`
        : input.prompt;

    await this.request("turn/start", {
      threadId: this.threadId,
      input: [{ type: "text", text: prompt }],
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
      model: input.model,
      ...(typeof effort === "string" ? { effort } : {}),
    });
  }

  async compact(): Promise<void> {
    if (!this.threadId) {
      this.onEvent({ type: "error", message: "No Codex thread to compact yet." });
      return;
    }
    this.onEvent({ type: "status", status: "running", message: "Compacting Codex context" });
    await this.request("thread/compact/start", {
      threadId: this.threadId,
    });
  }

  async close(): Promise<void> {
    this.stopped = true;
    await Promise.resolve(this.writer.end()).catch(() => undefined);
    this.proc.kill();
    await Promise.race([this.readLoop, this.proc.exited]).catch(() => undefined);
  }

  private async request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    const response = new Promise<JsonRpcResponse>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 10_000);
      this.pending.set(id, (value) => {
        clearTimeout(timeout);
        resolve(value);
      });
    });

    await this.write({ id, method, ...(params !== undefined ? { params } : {}) });
    const payload = await response;
    if (payload.error) {
      throw new Error(payload.error.message ?? `Codex app-server request failed: ${method}`);
    }
    return payload.result;
  }

  private notify(method: string, params?: unknown): Promise<void> {
    return this.write({ method, ...(params !== undefined ? { params } : {}) });
  }

  private async read(): Promise<void> {
    while (!this.stopped) {
      const chunk = await this.reader.read();
      if (chunk.done) break;
      this.remainder += this.textDecoder.decode(chunk.value, { stream: true });
      const lines = this.remainder.split("\n");
      this.remainder = lines.pop() ?? "";
      for (const line of lines) {
        await this.handleLine(line);
      }
    }
  }

  private async handleLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (isJsonRpcResponse(parsed)) {
      this.pending.get(Number(parsed.id))?.(parsed);
      this.pending.delete(Number(parsed.id));
      return;
    }

    if (isJsonRpcRequest(parsed)) {
      if (parsed.method === "item/tool/call") {
        const work = codexToolCallWorkEvent(parsed.params);
        if (work) this.onEvent(work);
      }
      await this.write({
        id: parsed.id,
        error: { code: -32601, message: `Method not found: ${parsed.method}` },
      });
      return;
    }

    if (isJsonRpcNotification(parsed)) {
      this.handleNotification(parsed);
    }
  }

  private handleNotification(notification: JsonRpcNotification): void {
    if (notification.method === "item/agentMessage/delta" && isRecord(notification.params)) {
      const delta = notification.params.delta;
      if (typeof delta === "string") {
        this.onEvent({ type: "delta", text: delta });
      }
      return;
    }
    if (notification.method === "item/reasoning/textDelta" && isRecord(notification.params)) {
      const delta = stringValue(notification.params, "delta");
      if (delta) this.onEvent({ type: "stream", stream: "thinking", text: delta });
      return;
    }
    if (
      notification.method === "item/reasoning/summaryTextDelta" &&
      isRecord(notification.params)
    ) {
      const delta = stringValue(notification.params, "delta");
      if (delta) this.onEvent({ type: "stream", stream: "thinking_summary", text: delta });
      return;
    }
    if (notification.method === "item/plan/delta" && isRecord(notification.params)) {
      const delta = stringValue(notification.params, "delta");
      if (delta) this.onEvent({ type: "stream", stream: "plan", text: delta });
      return;
    }
    if (
      notification.method === "item/commandExecution/outputDelta" &&
      isRecord(notification.params)
    ) {
      const delta = stringValue(notification.params, "delta");
      if (delta) this.onEvent({ type: "stream", stream: "command_output", text: delta });
      return;
    }
    if (
      notification.method === "item/fileChange/outputDelta" &&
      isRecord(notification.params)
    ) {
      const delta = stringValue(notification.params, "delta");
      if (delta) this.onEvent({ type: "stream", stream: "file_change_output", text: delta });
      return;
    }
    if (notification.method === "item/mcpToolCall/progress" && isRecord(notification.params)) {
      const summary =
        stringValue(notification.params, "message") ?? stringValue(notification.params, "summary");
      const id =
        stringValue(notification.params, "id") ??
        stringValue(notification.params, "itemId") ??
        stringValue(notification.params, "callId");
      this.onEvent({
        type: "work",
        ...(id ? { id } : {}),
        label: "MCP tool call",
        ...(summary ? { detail: summary } : {}),
        status: "running",
      });
      return;
    }
    if (notification.method === "item/started" || notification.method === "item/completed") {
      const work = codexLifecycleWorkEvent(
        notification.params,
        notification.method === "item/completed" ? "completed" : "started",
      );
      if (work) this.onEvent(work);
      return;
    }
    if (notification.method === "turn/completed") {
      this.onEvent({ type: "status", status: "ready", message: "Turn completed" });
      return;
    }
    if (notification.method === "thread/tokenUsage/updated") {
      const usage = normalizeCodexTokenUsage(notification.params);
      if (usage) {
        this.onEvent({ type: "usage", usage });
      }
      return;
    }
    if (notification.method === "thread/compacted") {
      this.onEvent({ type: "compacted", automatic: true });
      return;
    }
    if (notification.method === "error" && isRecord(notification.params)) {
      const error = notification.params.error;
      const message =
        isRecord(error) && typeof error.message === "string" ? error.message : "Codex error";
      this.onEvent({ type: "error", message });
    }
  }

  private async write(payload: Record<string, unknown>): Promise<void> {
    this.writer.write(`${JSON.stringify(payload)}\n`);
    await Promise.resolve(this.writer.flush());
  }
}
