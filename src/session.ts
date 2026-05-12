import { CodexAppServerSession } from "./session/codex.ts";
import { OpenCodeCliSession } from "./session/opencode.ts";
import { formatSkillPrompt, PiAgentSession } from "./session/pi-agent.ts";
import type { CompactSessionInput, SubmitTurnInput } from "./session/types.ts";

export type {
  CompactSessionInput,
  SessionCodeBlock,
  SessionEvent,
  SessionStatus,
  SessionStreamKind,
  SubmitTurnInput,
  TokenUsageSnapshot,
} from "./session/types.ts";

export class CodeSession {
  private codex: CodexAppServerSession | null = null;
  private readonly openCode = new OpenCodeCliSession();
  private readonly piAgent = new PiAgentSession();

  async submitTurn(input: SubmitTurnInput): Promise<void> {
    const nextInput = input.skillName && input.provider !== "piAi"
      ? {
          ...input,
          prompt: formatSkillPrompt(input.skillName, input.prompt),
        }
      : input;
    if (input.provider === "opencode") {
      await this.openCode.sendTurn(nextInput);
      return;
    }
    if (input.provider === "piAi") {
      await this.piAgent.sendTurn(nextInput);
      return;
    }
    if (input.provider !== "codex") {
      nextInput.onEvent({
        type: "error",
        message: "Submit is currently wired for Codex, OpenCode, and pi agent providers.",
      });
      return;
    }

    if (!this.codex) {
      nextInput.onEvent({ type: "status", status: "starting", message: "Starting Codex session" });
      this.codex = await CodexAppServerSession.start(nextInput.cwd, nextInput.onEvent);
    }

    await this.codex.sendTurn(nextInput);
  }

  async compactSession(input: CompactSessionInput): Promise<void> {
    if (input.provider === "opencode") {
      await this.openCode.compact(input);
      return;
    }
    if (input.provider === "piAi") {
      await this.piAgent.compact(input);
      return;
    }
    if (input.provider !== "codex") {
      input.onEvent({
        type: "error",
        message: "Manual compacting is currently wired for Codex and OpenCode.",
      });
      return;
    }
    if (!this.codex) {
      input.onEvent({ type: "error", message: "No Codex session to compact yet." });
      return;
    }
    await this.codex.compact();
  }

  async close(): Promise<void> {
    const current = this.codex;
    this.codex = null;
    await current?.close();
    await this.openCode.close();
    this.piAgent.close();
  }
}
