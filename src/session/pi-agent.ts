import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  getEnvApiKey,
  getModel,
  Type,
  type KnownProvider,
  type Model as PiModel,
} from "@earendil-works/pi-ai";

import { BUNDLED_SKILL_DIRS } from "../bundled/skills.ts";
import { AgentHarness } from "../pi-harness/agent-harness.ts";
import { NodeExecutionEnv } from "../pi-harness/env/nodejs.ts";
import { Session as PiHarnessSession } from "../pi-harness/session/session.ts";
import { InMemorySessionStorage } from "../pi-harness/session/storage/memory.ts";
import { loadSkills } from "../pi-harness/skills.ts";
import { formatSkillsForSystemPrompt } from "../pi-harness/system-prompt.ts";
import type { AgentHarnessEvent, Skill } from "../pi-harness/types.ts";
import type { TuiMode } from "../provider.ts";
import type { CompactSessionInput, PiToolDetails, SessionCodeBlock, SessionEvent, SubmitTurnInput } from "./types.ts";
import {
  addedFileDiff,
  detailLines,
  executionBlockFromRecord,
  executionBlockFromToolArgs,
  filePathToFenceLanguage,
  findStringValue,
  findValue,
  isRecord,
  replacementDiff,
  stringifyCompact,
} from "./utils.ts";

export class PiAgentSession {
  private harness: AgentHarness | null = null;
  private env: NodeExecutionEnv | null = null;
  private providerId: KnownProvider | null = null;
  private modelId: string | null = null;
  private cwd = process.cwd();
  private mode: TuiMode = "build";
  private readonly sessionId = `pi-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  async sendTurn(input: SubmitTurnInput): Promise<void> {
    if (!input.apiProviderId) {
      input.onEvent({ type: "error", message: "No pi-ai provider was selected." });
      return;
    }

    const model = getModel(input.apiProviderId, input.model as never) as PiModel<string> | undefined;
    if (!model) {
      input.onEvent({
        type: "error",
        message: `Model ${input.model} was not found for ${input.apiProviderId}.`,
      });
      return;
    }

    this.cwd = input.cwd;
    this.mode = input.mode;
    const harness = await this.ensureHarness(input.apiProviderId, input.model, model, input.options);
    this.env!.cwd = input.cwd;
    await harness.setModel(model);
    await harness.setThinkingLevel(piThinkingLevel(input.options));
    await harness.setActiveTools(createPiAgentTools(this.env!, input.mode).map((tool) => tool.name));

    const unsubscribe = harness.subscribe((event) => {
      translatePiHarnessEvent(event, input.onEvent);
    });

    input.onEvent({ type: "status", status: "starting", message: `Starting ${model.provider} agent` });
    try {
      if (input.skillName) {
        await harness.skill(input.skillName, input.prompt || undefined);
      } else {
        await harness.prompt(input.prompt);
      }
      input.onEvent({ type: "status", status: "ready", message: `${model.name} turn completed` });
    } catch (error) {
      input.onEvent({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      unsubscribe();
    }
  }

  async compact(input: CompactSessionInput): Promise<void> {
    if (!this.harness) {
      input.onEvent({ type: "error", message: "No pi agent session to compact yet." });
      return;
    }
    const unsubscribe = this.harness.subscribe((event) => {
      translatePiHarnessEvent(event, input.onEvent);
    });
    try {
      await this.harness.compact();
      input.onEvent({ type: "status", status: "ready", message: "Pi agent context compacted" });
    } catch (error) {
      input.onEvent({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      unsubscribe();
    }
  }

  close(): void {
    void this.harness?.abort().catch(() => undefined);
    void this.env?.cleanup().catch(() => undefined);
    this.harness = null;
    this.env = null;
  }

  private async ensureHarness(
    providerId: KnownProvider,
    modelId: string,
    model: PiModel<string>,
    options: Record<string, string | boolean>,
  ): Promise<AgentHarness> {
    if (!this.harness) {
      this.providerId = providerId;
      this.modelId = modelId;
      this.env = new NodeExecutionEnv({ cwd: this.cwd, shellEnv: process.env });
      const session = new PiHarnessSession(
        new InMemorySessionStorage({
          metadata: { id: this.sessionId, createdAt: new Date().toISOString() },
        }),
      );
      const tools = createPiAgentTools(this.env, this.mode);
      const skills = await loadBundledSkills(this.env);
      this.harness = new AgentHarness({
        env: this.env,
        session,
        model,
        thinkingLevel: piThinkingLevel(options),
        tools,
        activeToolNames: tools.map((tool) => tool.name),
        resources: { skills },
        requestAuth: async (authModel) => {
          const apiKey = getEnvApiKey(authModel.provider as KnownProvider);
          return apiKey ? { apiKey } : undefined;
        },
        systemPrompt: ({ resources }) => piSystemPrompt(this.cwd, this.mode, resources.skills ?? []),
      });
      this.harness.agent.sessionId = this.sessionId;
      this.harness.agent.toolExecution = "sequential";
      return this.harness;
    }

    this.providerId = providerId;
    this.modelId = modelId;
    return this.harness;
  }
}

async function loadBundledSkills(env: NodeExecutionEnv): Promise<Skill[]> {
  const result = await loadSkills(env, BUNDLED_SKILL_DIRS);
  return result.skills;
}

function piThinkingLevel(options: Record<string, string | boolean>) {
  const value = options.reasoning;
  return value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh"
    ? value
    : "off";
}

export function formatSkillPrompt(skillName: string, prompt: string): string {
  return prompt
    ? `Use the installed skill "${skillName}" for this request.\n\n${prompt}`
    : `Use the installed skill "${skillName}" for this request.`;
}

function createPiAgentTools(env: NodeExecutionEnv, mode: TuiMode): AgentTool[] {
  const allowMutation = mode === "build";
  return [
    {
      name: "ls",
      label: "List directory",
      description: "List files and folders in a directory.",
      parameters: Type.Object({
        path: Type.Optional(Type.String({ description: "Directory path. Relative paths resolve from the working directory." })),
      }),
      execute: async (_toolCallId, params) => {
        const args = params as { path?: string };
        const target = args.path?.trim() || ".";
        const entries = await env.listDir(target);
        const rows = entries
          .slice(0, 200)
          .map((entry) => `${entry.kind === "directory" ? "dir " : "file"} ${entry.name}`);
        return piTextResult(rows.join("\n") || "(empty)", { path: target });
      },
    },
    {
      name: "read",
      label: "Read file",
      description: "Read a UTF-8 text file.",
      parameters: Type.Object({
        path: Type.String({ description: "File path. Relative paths resolve from the working directory." }),
      }),
      execute: async (_toolCallId, params) => {
        const args = params as { path: string };
        const text = await env.readTextFile(args.path);
        return piTextResult(text.slice(0, 80_000), { path: args.path });
      },
    },
    {
      name: "write",
      label: "Write file",
      description: "Write a UTF-8 text file. Only available in build mode.",
      parameters: Type.Object({
        path: Type.String({ description: "File path. Relative paths resolve from the working directory." }),
        content: Type.String({ description: "Full file content to write." }),
      }),
      execute: async (_toolCallId, params) => {
        const args = params as { path: string; content: string };
        if (!allowMutation) throw new Error("write is disabled in plan mode.");
        const previousContent = await env.readTextFile(args.path).catch(() => undefined);
        await env.writeFile(args.path, args.content);
        return piTextResult(`Wrote ${args.content.length} bytes to ${args.path}`, {
          path: args.path,
          previousContent,
          newContent: args.content,
        });
      },
      executionMode: "sequential",
    },
    {
      name: "edit",
      label: "Edit file",
      description: "Replace text in a UTF-8 file. Only available in build mode.",
      parameters: Type.Object({
        path: Type.String({ description: "File path. Relative paths resolve from the working directory." }),
        oldText: Type.String({ description: "Exact text to replace." }),
        newText: Type.String({ description: "Replacement text." }),
      }),
      execute: async (_toolCallId, params) => {
        const args = params as { path: string; oldText: string; newText: string };
        if (!allowMutation) throw new Error("edit is disabled in plan mode.");
        const current = await env.readTextFile(args.path);
        if (!current.includes(args.oldText)) throw new Error(`Text to replace was not found in ${args.path}`);
        const next = current.replace(args.oldText, args.newText);
        await env.writeFile(args.path, next);
        return piTextResult(`Edited ${args.path}`, {
          path: args.path,
          oldText: args.oldText,
          newText: args.newText,
          previousContent: current,
          newContent: next,
        });
      },
      executionMode: "sequential",
    },
    {
      name: "bash",
      label: "Run shell command",
      description: "Run a shell command in the working directory. Mutating commands are only allowed in build mode.",
      parameters: Type.Object({
        command: Type.String({ description: "Command to run." }),
        timeout: Type.Optional(Type.Number({ description: "Timeout in seconds, default 30." })),
      }),
      execute: async (_toolCallId, params, signal) => {
        const args = params as { command: string; timeout?: number };
        if (!allowMutation && mayMutateShell(args.command)) {
          throw new Error("Mutating shell commands are disabled in plan mode.");
        }
        const result = await env.exec(args.command, { timeout: args.timeout ?? 30, signal });
        const text = [
          result.stdout ? `stdout:\n${result.stdout}` : "",
          result.stderr ? `stderr:\n${result.stderr}` : "",
          `exit code: ${result.exitCode}`,
        ]
          .filter(Boolean)
          .join("\n\n");
        return piTextResult(text.slice(0, 80_000), {
          command: args.command,
          exitCode: result.exitCode,
        });
      },
      executionMode: "sequential",
    },
  ];
}

function piTextResult(text: string, details: PiToolDetails = {}) {
  return {
    content: [{ type: "text" as const, text }],
    details: { ...details, text },
  };
}

function mayMutateShell(command: string): boolean {
  return /\b(rm|mv|cp|chmod|chown|mkdir|rmdir|touch|tee|sed\s+-i|perl\s+-pi|git\s+(?:add|commit|checkout|reset|clean|merge|rebase|pull|push)|bun\s+(?:add|remove|install)|npm\s+(?:install|i|uninstall|remove)|pnpm\s+(?:add|remove|install)|yarn\s+(?:add|remove|install))\b/u.test(command);
}

function piSystemPrompt(cwd: string, mode: TuiMode, skills: Skill[] = []): string {
  const date = new Date().toISOString().slice(0, 10);
  const skillPrompt = formatSkillsForSystemPrompt(skills);
  return `You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.

Available tools:
- read: Read a UTF-8 text file.
- bash: Run shell commands in the working directory.
- edit: Replace exact text in a file.
- write: Create or overwrite a file.
- ls: List files and folders.

Guidelines:
- Be concise in your responses.
- Show file paths clearly when working with files.
- Prefer read, ls, and bash for exploration before editing.
- When changing files, summarize exact files changed and verification performed.
${mode === "plan" ? "- Plan mode is active. Propose a concise implementation plan only. Do not edit files or run mutating commands." : ""}
${skillPrompt ? `\n${skillPrompt}\n` : ""}

Current date: ${date}
Current working directory: ${cwd}`;
}

function translatePiHarnessEvent(event: AgentHarnessEvent, onEvent: (event: SessionEvent) => void): void {
  if (event.type === "session_compact") {
    onEvent({ type: "compacted", automatic: false });
    return;
  }
  if (event.type === "agent_start") {
    onEvent({ type: "status", status: "running", message: "Running pi agent" });
    return;
  }
  if (event.type === "message_update") {
    const update = event.assistantMessageEvent;
    if (update.type === "text_delta") {
      onEvent({ type: "delta", text: update.delta });
      return;
    }
    if (update.type === "thinking_delta") {
      onEvent({ type: "stream", stream: "thinking", text: update.delta });
      return;
    }
    if (update.type === "toolcall_start") {
      onEvent({
        type: "work",
        id: `pi-toolcall-${update.contentIndex}`,
        label: "Preparing tool call",
        status: "started",
      });
      return;
    }
  }
  if (event.type === "message_end" && event.message.role === "assistant") {
    const usage = event.message.usage;
    onEvent({
      type: "usage",
      usage: {
        usedTokens: usage.totalTokens,
        inputTokens: usage.input,
        cachedInputTokens: usage.cacheRead,
        outputTokens: usage.output,
        lastUsedTokens: usage.totalTokens,
      },
    });
    if (event.message.errorMessage) {
      onEvent({ type: "error", message: event.message.errorMessage });
    }
    return;
  }
  if (event.type === "tool_execution_start") {
    onEvent({
      type: "work",
      id: event.toolCallId,
      label: event.toolName,
      detail: piToolWorkDetail(event.toolName, event.args),
      ...(piToolCode(event.toolName, event.args) ? { code: piToolCode(event.toolName, event.args) } : {}),
      status: "started",
    });
    return;
  }
  if (event.type === "tool_execution_update") {
    onEvent({
      type: "work",
      id: event.toolCallId,
      label: event.toolName,
      detail: piToolDetail(event.partialResult),
      status: "running",
    });
    return;
  }
  if (event.type === "tool_execution_end") {
    onEvent({
      type: "work",
      id: event.toolCallId,
      label: event.toolName,
      detail: piToolDetail(event.result),
      ...(piToolCode(event.toolName, event.result) ? { code: piToolCode(event.toolName, event.result) } : {}),
      status: event.isError ? "failed" : "completed",
    });
    return;
  }
  if (event.type === "tool_call") {
    const code = piToolCode(event.toolName, event.input);
    onEvent({
      type: "work",
      id: event.toolCallId,
      label: event.toolName,
      detail: piToolWorkDetail(event.toolName, event.input),
      ...(code ? { code } : {}),
      status: "started",
    });
    return;
  }
  if (event.type === "tool_result") {
    const code =
      piToolCode(event.toolName, event.details) ??
      piToolCode(event.toolName, event.input);
    onEvent({
      type: "work",
      id: event.toolCallId,
      label: event.toolName,
      detail: piToolResultDetail(event),
      ...(code ? { code } : {}),
      status: event.isError ? "failed" : "completed",
    });
  }
}

function piToolDetail(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const details = isRecord(value.details) ? value.details : value;
  if (typeof details.command === "string" && typeof details.exitCode === "number") {
    return `${details.command} -> ${details.exitCode}`;
  }
  if (typeof details.path === "string") return details.path;
  if (typeof details.text === "string") return details.text.slice(0, 500);
  return undefined;
}

function piToolWorkDetail(toolName: string, value: unknown): string | undefined {
  const record = piToolRecord(value);
  if (!record) return undefined;
  return detailLines([
    ["tool", toolName],
    ["path", findValue(record, ["path", "filePath", "filepath"])],
    ["command", findValue(record, ["command", "cmd"])],
    ["args", value],
  ]);
}

function piToolResultDetail(event: Extract<AgentHarnessEvent, { type: "tool_result" }>): string | undefined {
  const details = piToolRecord(event.details);
  return detailLines([
    ["tool", event.toolName],
    ["path", findValue(details ?? {}, ["path", "filePath", "filepath"])],
    ["command", findValue(details ?? {}, ["command", "cmd"])],
    ["output", piToolDetail(event.details)],
    ["args", event.input],
    ["raw", stringifyCompact(event.details, 900)],
  ]);
}

function piToolCode(toolName: string, value: unknown): SessionCodeBlock | undefined {
  const record = piToolRecord(value);
  if (!record) return undefined;

  const explicit = executionBlockFromRecord(record, toolName);
  if (explicit) return explicit;

  const previousContent = findStringValue(record, ["previousContent"]);
  const newContent = findStringValue(record, ["newContent"]);
  const path = findStringValue(record, ["path", "filePath", "filepath"]) ?? undefined;
  if (previousContent !== null && newContent !== null) {
    const content =
      previousContent.length === 0
        ? addedFileDiff(path ?? "generated", newContent)
        : replacementDiff(path ?? "edited", previousContent, newContent);
    return {
      kind: "diff",
      title: path ? `Diff: ${path}` : "Diff",
      ...(path ? { path } : {}),
      filetype: filePathToFenceLanguage(path),
      content,
    };
  }

  const fromArgs = executionBlockFromToolArgs(record, toolName);
  return fromArgs;
}

function piToolRecord(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  return isRecord(value.details) ? value.details : value;
}
