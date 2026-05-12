import type { KnownProvider } from "@earendil-works/pi-ai";

import type { ProviderDriverKind, TuiMode } from "../provider.ts";

export type SessionStatus = "idle" | "starting" | "running" | "ready" | "error";
export type SessionStreamKind =
  | "assistant"
  | "thinking"
  | "thinking_summary"
  | "plan"
  | "command_output"
  | "file_change_output";

export interface SessionCodeBlock {
  kind?: "code" | "diff";
  title?: string;
  path?: string;
  type?: string;
  filetype?: string;
  content: string;
}

export interface TokenUsageSnapshot {
  usedTokens: number;
  totalProcessedTokens?: number;
  maxTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  lastUsedTokens?: number;
  compactsAutomatically?: boolean;
}

export interface SubmitTurnInput {
  provider: ProviderDriverKind;
  apiProviderId?: KnownProvider;
  prompt: string;
  skillName?: string;
  model: string;
  mode: TuiMode;
  options: Record<string, string | boolean>;
  cwd: string;
  onEvent: (event: SessionEvent) => void;
}

export interface CompactSessionInput {
  provider: ProviderDriverKind;
  apiProviderId?: KnownProvider;
  model: string;
  cwd: string;
  onEvent: (event: SessionEvent) => void;
}

export type SessionEvent =
  | { type: "status"; status: SessionStatus; message?: string }
  | { type: "delta"; text: string }
  | { type: "stream"; stream: SessionStreamKind; text: string }
  | {
      type: "work";
      id?: string;
      label: string;
      detail?: string;
      code?: SessionCodeBlock;
      status?: "started" | "running" | "completed" | "failed";
    }
  | { type: "usage"; usage: TokenUsageSnapshot }
  | { type: "compacted"; automatic?: boolean; overflow?: boolean }
  | { type: "error"; message: string };

export interface JsonRpcResponse {
  id: number | string;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
}

export interface JsonRpcRequest {
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

export interface CodexThreadStartResponse {
  thread: {
    id: string;
  };
}

export type OpenCodeParsedEvent =
  | SessionEvent
  | { type: "session"; sessionId: string };

export type PiToolDetails = {
  text?: string;
  command?: string;
  path?: string;
  exitCode?: number;
  previousContent?: string;
  newContent?: string;
  oldText?: string;
  newText?: string;
  unifiedDiff?: string;
};

export interface OpenCodeCliPart {
  id: string;
  messageID?: string;
  messageId?: string;
  callID?: string;
  callId?: string;
  type?: string;
  tool?: string;
  text?: string;
  args?: unknown;
  input?: unknown;
  params?: unknown;
  state?: {
    status?: string;
    title?: string;
    output?: string;
    error?: string;
  };
}
