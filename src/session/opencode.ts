import {
  createOpencodeClient,
  createOpencodeServer,
  type OpencodeClient,
} from "@opencode-ai/sdk/v2";
import { spawn, type Subprocess } from "bun";

import type {
  CompactSessionInput,
  OpenCodeCliPart,
  OpenCodeParsedEvent,
  SessionEvent,
  SubmitTurnInput,
} from "./types.ts";
import {
  appendOpenCodeAssistantTextDelta,
  extractGenericTokenUsage,
  extractLooseOpenCodeDelta,
  extractOpenCodeCompaction,
  extractOpenCodePartTokenUsage,
  fallbackOpenCodeText,
  findStringValue,
  isAssistantTextShape,
  isOpenCodeCompacting,
  isOpenCodeEventForSession,
  isOpenCodeTextPart,
  isRecord,
  mergeOpenCodeAssistantText,
  openCodeEventErrorMessage,
  openCodeEventInfo,
  openCodeEventPart,
  openCodeEventStatusType,
  openCodePartMessageId,
  openCodeRole,
  openCodeStreamForPart,
  openCodeToolWorkEvent,
  parseOpenCodeModel,
  stringValue,
  textFromOpenCodePart,
  waitForOpenCodeServerUrl,
} from "./utils.ts";

export class OpenCodeCliSession {
  private sessionId: string | null = null;
  private activeProcess: Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private readonly eventTranslator = new OpenCodeCliEventTranslator();
  private sdkSession: OpenCodeSdkSession | null = null;

  async sendTurn(input: SubmitTurnInput): Promise<void> {
    try {
      const sdkSession = await this.ensureSdkSession(input);
      await sdkSession.sendTurn(input);
      this.sessionId = sdkSession.sessionId;
      return;
    } catch (error) {
      input.onEvent({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
  }

  private async sendTurnViaCli(input: SubmitTurnInput): Promise<void> {
    input.onEvent({ type: "status", status: "running", message: "Running OpenCode turn" });

    const agent = typeof input.options.agent === "string" ? input.options.agent : undefined;
    const variant = typeof input.options.variant === "string" ? input.options.variant : undefined;
    const prompt =
      input.mode === "plan"
        ? `Plan mode: propose a concise implementation plan only. Do not edit files yet.\n\n${input.prompt}`
        : input.prompt;

    const args = [
      "run",
      "--format",
      "json",
      "--model",
      input.model,
      "--dir",
      input.cwd,
      "--dangerously-skip-permissions",
      ...(this.sessionId ? ["--session", this.sessionId] : []),
      ...(agent ? ["--agent", agent] : input.mode === "plan" ? ["--agent", "plan"] : []),
      ...(variant ? ["--variant", variant] : []),
      prompt,
    ];

    const proc = spawn(["opencode", ...args], {
      cwd: input.cwd,
      env: process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.activeProcess = proc;

    let rawStdout = "";
    let emittedText = false;
    const stdoutTask = this.readOpenCodeStdout(proc.stdout, (event) => {
      if (event.type === "delta") {
        emittedText = true;
        input.onEvent(event);
        return;
      }
      if (event.type === "usage") {
        input.onEvent(event);
        return;
      }
      if (event.type === "status" || event.type === "compacted") {
        input.onEvent(event);
        return;
      }
      if (event.type === "session") {
        this.sessionId = event.sessionId;
      }
    }).then((raw) => {
      rawStdout = raw;
    });
    const stderrTask = new Response(proc.stderr).text();
    const [exitCode, stderr] = await Promise.all([proc.exited, stderrTask, stdoutTask]).then(
      ([code, err]) => [code, err] as const,
    );

    this.activeProcess = null;
    if (exitCode !== 0) {
      input.onEvent({
        type: "error",
        message: stderr.trim() || `OpenCode exited with ${exitCode}`,
      });
      return;
    }

    if (!emittedText) {
      const fallback = fallbackOpenCodeText(rawStdout);
      if (fallback) input.onEvent({ type: "delta", text: fallback });
    }
    input.onEvent({ type: "status", status: "ready", message: "OpenCode turn completed" });
  }

  async close(): Promise<void> {
    this.activeProcess?.kill();
    this.activeProcess = null;
    await this.sdkSession?.close();
    this.sdkSession = null;
  }

  async compact(input: CompactSessionInput): Promise<void> {
    if (this.sdkSession) {
      await this.sdkSession.compact(input);
      return;
    }
    if (!this.sessionId) {
      input.onEvent({ type: "error", message: "No OpenCode session to compact yet." });
      return;
    }
    const parsedModel = parseOpenCodeModel(input.model);
    if (!parsedModel) {
      input.onEvent({
        type: "error",
        message: "OpenCode manual compact requires a provider/model model slug.",
      });
      return;
    }

    input.onEvent({ type: "status", status: "running", message: "Compacting OpenCode context" });
    const proc = spawn(["opencode", "serve", "--hostname=127.0.0.1", "--port=0"], {
      cwd: input.cwd,
      env: process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.activeProcess = proc;

    let stderr = "";
    const stderrTask = new Response(proc.stderr)
      .text()
      .then((text) => {
        stderr = text;
      })
      .catch(() => undefined);

    try {
      const serverUrl = await waitForOpenCodeServerUrl(proc.stdout);
      const url = new URL(`/session/${encodeURIComponent(this.sessionId)}/summarize`, serverUrl);
      url.searchParams.set("directory", input.cwd);
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          providerID: parsedModel.providerId,
          modelID: parsedModel.modelId,
          auto: false,
        }),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        input.onEvent({
          type: "error",
          message: body.trim() || `OpenCode compact failed with HTTP ${response.status}`,
        });
        return;
      }
      input.onEvent({ type: "compacted", automatic: false });
      input.onEvent({ type: "status", status: "ready", message: "OpenCode context compacted" });
    } catch (error) {
      input.onEvent({
        type: "error",
        message:
          error instanceof Error
            ? error.message
            : stderr.trim() || "OpenCode compact failed.",
      });
    } finally {
      proc.kill();
      this.activeProcess = null;
      await Promise.race([proc.exited, stderrTask, new Promise((resolve) => setTimeout(resolve, 500))]).catch(
        () => undefined,
      );
    }
  }

  private async readOpenCodeStdout(
    stream: ReadableStream<Uint8Array>,
    emit: (event: OpenCodeParsedEvent) => void,
  ): Promise<string> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let remainder = "";
    let raw = "";

    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const text = decoder.decode(chunk.value, { stream: true });
      raw += text;
      remainder += text;
      const lines = remainder.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        this.eventTranslator.handleJsonLine(line, emit);
      }
    }
    if (remainder.trim()) {
      this.eventTranslator.handleJsonLine(remainder, emit);
    }
    return raw;
  }

  private async ensureSdkSession(input: SubmitTurnInput): Promise<OpenCodeSdkSession> {
    if (this.sdkSession) return this.sdkSession;
    input.onEvent({ type: "status", status: "starting", message: "Starting OpenCode server" });
    this.sdkSession = await OpenCodeSdkSession.start(input.cwd, input.onEvent);
    return this.sdkSession;
  }
}

class OpenCodeSdkSession {
  readonly sessionId: string;
  private readonly client: OpencodeClient;
  private readonly server: { close(): void };
  private readonly eventTranslator = new OpenCodeCliEventTranslator();
  private readonly abortController = new AbortController();
  private eventPump: Promise<void>;
  private turnEmitter: ((event: SessionEvent) => void) | null = null;
  private resolveIdle: (() => void) | null = null;

  private constructor(input: {
    client: OpencodeClient;
    server: { close(): void };
    sessionId: string;
    eventPump: Promise<void>;
  }) {
    this.client = input.client;
    this.server = input.server;
    this.sessionId = input.sessionId;
    this.eventPump = input.eventPump;
  }

  static async start(
    cwd: string,
    onEvent: (event: SessionEvent) => void,
  ): Promise<OpenCodeSdkSession> {
    const server = await createOpencodeServer({ hostname: "127.0.0.1", port: 0 });
    const client = createOpencodeClient({
      baseUrl: server.url,
      directory: cwd,
      throwOnError: true,
    });
    const created = await client.session.create({
      directory: cwd,
      title: "Mucode TUI",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    });
    const sessionId = created.data?.id;
    if (!sessionId) {
      server.close();
      throw new Error("OpenCode session.create returned no session id.");
    }

    const sdkSession = new OpenCodeSdkSession({
      client,
      server,
      sessionId,
      eventPump: Promise.resolve(),
    });
    const subscription = await client.event.subscribe(undefined, {
      signal: sdkSession.abortController.signal,
    });
    sdkSession.eventPump = sdkSession.pumpEvents(subscription, onEvent);
    onEvent({ type: "status", status: "ready", message: "OpenCode session ready" });
    return sdkSession;
  }

  async sendTurn(input: SubmitTurnInput): Promise<void> {
    const model = parseOpenCodeModel(input.model);
    if (!model) {
      throw new Error("OpenCode turns require a provider/model model slug.");
    }

    const agent = typeof input.options.agent === "string" ? input.options.agent : undefined;
    const variant = typeof input.options.variant === "string" ? input.options.variant : undefined;
    const prompt =
      input.mode === "plan"
        ? `Plan mode: propose a concise implementation plan only. Do not edit files yet.\n\n${input.prompt}`
        : input.prompt;

    input.onEvent({ type: "status", status: "running", message: "Running OpenCode turn" });
    this.turnEmitter = input.onEvent;
    const idle = new Promise<void>((resolve) => {
      this.resolveIdle = resolve;
    });

    try {
      await this.client.session.promptAsync({
        sessionID: this.sessionId,
        directory: input.cwd,
        model: { providerID: model.providerId, modelID: model.modelId },
        ...(agent ? { agent } : input.mode === "plan" ? { agent: "plan" } : {}),
        ...(variant ? { variant } : {}),
        parts: [{ type: "text", text: prompt }],
      });

      await idle;
      input.onEvent({ type: "status", status: "ready", message: "OpenCode turn completed" });
    } finally {
      this.resolveIdle = null;
      this.turnEmitter = null;
    }
  }

  async compact(input: CompactSessionInput): Promise<void> {
    const model = parseOpenCodeModel(input.model);
    if (!model) {
      input.onEvent({
        type: "error",
        message: "OpenCode manual compact requires a provider/model model slug.",
      });
      return;
    }

    input.onEvent({ type: "status", status: "running", message: "Compacting OpenCode context" });
    await this.client.session.summarize({
      sessionID: this.sessionId,
      directory: input.cwd,
      providerID: model.providerId,
      modelID: model.modelId,
      auto: false,
    });
    input.onEvent({ type: "compacted", automatic: false });
    input.onEvent({ type: "status", status: "ready", message: "OpenCode context compacted" });
  }

  async close(): Promise<void> {
    this.abortController.abort();
    await this.client.session.abort({ sessionID: this.sessionId }).catch(() => undefined);
    this.server.close();
    await Promise.race([
      this.eventPump.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
  }

  private async pumpEvents(
    subscription: { stream: AsyncIterable<unknown> },
    defaultEmit: (event: SessionEvent) => void,
  ): Promise<void> {
    try {
      for await (const event of subscription.stream) {
        if (this.abortController.signal.aborted) break;
        if (!isOpenCodeEventForSession(event, this.sessionId)) continue;

        const emit = (event: OpenCodeParsedEvent) => {
          if (event.type === "session") return;
          (this.turnEmitter ?? defaultEmit)(event);
        };
        const status = openCodeEventStatusType(event);
        if (status === "busy") {
          emit({ type: "status", status: "running", message: "OpenCode is running" });
        }
        if (status === "idle" || event.type === "session.idle") {
          this.resolveIdle?.();
        }
        if (event.type === "session.error") {
          emit({ type: "error", message: openCodeEventErrorMessage(event) });
          this.resolveIdle?.();
        }

        this.eventTranslator.handleEvent(event, (translated) => {
          if (translated.type !== "session") emit(translated);
        });
      }
    } catch (error) {
      if (!this.abortController.signal.aborted) {
        defaultEmit({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}


class OpenCodeCliEventTranslator {
  private readonly messageRoleById = new Map<string, "user" | "assistant">();
  private readonly partById = new Map<string, OpenCodeCliPart>();
  private readonly emittedTextByPartId = new Map<string, string>();

  handleEvent(event: unknown, emit: (event: OpenCodeParsedEvent) => void): void {
    if (isRecord(event)) {
      this.handleParsedEvent(event, emit);
    }
  }

  handleJsonLine(line: string, emit: (event: OpenCodeParsedEvent) => void): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (isRecord(parsed)) {
      this.handleParsedEvent(parsed, emit);
    }
  }

  private handleParsedEvent(
    parsed: Record<string, unknown>,
    emit: (event: OpenCodeParsedEvent) => void,
  ): void {
    const sessionId = findStringValue(parsed, ["sessionID", "sessionId"]);
    if (sessionId) {
      emit({ type: "session", sessionId });
    }

    const compaction = extractOpenCodeCompaction(parsed);
    if (compaction) {
      emit({ type: "compacted", ...compaction });
    }

    if (isOpenCodeCompacting(parsed)) {
      emit({ type: "status", status: "running", message: "Compacting context" });
    }

    const usage = extractGenericTokenUsage(parsed);
    if (usage) {
      emit({ type: "usage", usage: { ...usage, compactsAutomatically: true } });
    }

    switch (parsed.type) {
      case "message.updated": {
        const info = openCodeEventInfo(parsed);
        const messageId = stringValue(info, "id");
        const role = openCodeRole(info);
        if (!messageId || !role) break;

        this.messageRoleById.set(messageId, role);
        if (role === "assistant") {
          for (const part of this.partById.values()) {
            if (openCodePartMessageId(part) === messageId) {
              this.emitTextPartDelta(part, emit);
            }
          }
        }
        break;
      }
      case "message.removed": {
        const messageId = findStringValue(parsed, ["messageID", "messageId"]);
        if (messageId) this.messageRoleById.delete(messageId);
        break;
      }
      case "message.part.updated": {
        const part = openCodeEventPart(parsed);
        if (!part) break;

        this.partById.set(part.id, part);
        if (part.type === "tool") {
          emit(openCodeToolWorkEvent(part));
        } else if (this.roleForPart(part) === "assistant") {
          this.emitTextPartDelta(part, emit);
        } else if (isAssistantTextShape(parsed)) {
          this.emitTextPartDelta(part, emit);
        }
        break;
      }
      case "message.part.delta": {
        this.handlePartDelta(parsed, emit);
        break;
      }
      case "step_finish": {
        const usage = extractOpenCodePartTokenUsage(parsed);
        if (usage) {
          emit({ type: "usage", usage: { ...usage, compactsAutomatically: true } });
        }
        break;
      }
      case "session.status": {
        break;
      }
      case "text": {
        const part = openCodeEventPart(parsed);
        if (part) {
          this.partById.set(part.id, part);
          this.emitTextPartDelta(part, emit);
          break;
        }
        const text = stringValue(parsed, "text");
        if (text) emit({ type: "delta", text });
        break;
      }
      default: {
        const delta = extractLooseOpenCodeDelta(parsed);
        if (delta) emit({ type: "delta", text: delta });
      }
    }
  }

  private handlePartDelta(
    event: Record<string, unknown>,
    emit: (event: OpenCodeParsedEvent) => void,
  ): void {
    const properties = isRecord(event.properties) ? event.properties : event;
    const partId = stringValue(properties, "partID") ?? stringValue(properties, "partId");
    if (!partId) return;

    const existingPart = this.partById.get(partId);
    if (existingPart && this.roleForPart(existingPart) !== "assistant") return;
    const stream = openCodeStreamForPart(existingPart);

    const delta = stringValue(properties, "delta") ?? stringValue(properties, "text");
    if (!delta) return;

    const previousText =
      this.emittedTextByPartId.get(partId) ??
      (existingPart ? textFromOpenCodePart(existingPart) : undefined) ??
      "";
    const { nextText, deltaToEmit } = appendOpenCodeAssistantTextDelta(previousText, delta);
    if (!deltaToEmit) return;

    this.emittedTextByPartId.set(partId, nextText);
    if (existingPart && isOpenCodeTextPart(existingPart)) {
      this.partById.set(partId, { ...existingPart, text: nextText });
    }
    emit(
      stream === "assistant"
        ? { type: "delta", text: deltaToEmit }
        : { type: "stream", stream, text: deltaToEmit },
    );
  }

  private emitTextPartDelta(
    part: OpenCodeCliPart,
    emit: (event: OpenCodeParsedEvent) => void,
  ): void {
    const text = textFromOpenCodePart(part);
    if (text === undefined) return;

    const previousText = this.emittedTextByPartId.get(part.id);
    const { latestText, deltaToEmit } = mergeOpenCodeAssistantText(previousText, text);
    this.emittedTextByPartId.set(part.id, latestText);
    if (latestText !== text && isOpenCodeTextPart(part)) {
      this.partById.set(part.id, { ...part, text: latestText });
    }
    if (deltaToEmit) {
      const stream = openCodeStreamForPart(part);
      emit(
        stream === "assistant"
          ? { type: "delta", text: deltaToEmit }
          : { type: "stream", stream, text: deltaToEmit },
      );
    }
  }

  private roleForPart(part: OpenCodeCliPart): "user" | "assistant" | undefined {
    const messageId = openCodePartMessageId(part);
    if (!messageId) return undefined;
    return this.messageRoleById.get(messageId);
  }
}
