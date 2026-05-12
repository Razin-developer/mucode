import type {
  CodexThreadStartResponse,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  OpenCodeCliPart,
  SessionCodeBlock,
  SessionEvent,
  SessionStreamKind,
  TokenUsageSnapshot,
} from "./types.ts";

export function isCodexThreadStartResponse(value: unknown): value is CodexThreadStartResponse {
  return (
    isRecord(value) &&
    isRecord(value.thread) &&
    typeof value.thread.id === "string"
  );
}

export function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  return isRecord(value) && ("result" in value || "error" in value) && value.id !== undefined;
}

export function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  return isRecord(value) && typeof value.method === "string" && value.id !== undefined;
}

export function isJsonRpcNotification(value: unknown): value is JsonRpcNotification {
  return isRecord(value) && typeof value.method === "string" && value.id === undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function codexLifecycleWorkEvent(
  value: unknown,
  status: "started" | "completed",
): SessionEvent | null {
  if (!isRecord(value)) return null;
  const item = isRecord(value.item) ? value.item : value;
  const itemType = stringValue(item, "type");
  const label = codexItemLabel(itemType);
  if (!label) return null;
  const detail = detailLines([
    ["item id", stringValue(item, "id")],
    ["type", itemType],
    ...recordDetailEntries(item),
    ["raw", stringifyCompact(item, 900)],
  ]);
  return {
    type: "work",
    ...(stringValue(item, "id") ? { id: stringValue(item, "id")! } : {}),
    label,
    ...(detail ? { detail } : {}),
    ...(status === "completed" ? { code: executionBlockFromRecord(item, label) } : {}),
    status,
  };
}

export function codexToolCallWorkEvent(value: unknown): SessionEvent | null {
  if (!isRecord(value)) return null;
  const tool = isRecord(value.tool) ? value.tool : value;
  const callId =
    stringValue(value, "callId") ??
    stringValue(value, "callID") ??
    stringValue(value, "requestId") ??
    stringValue(value, "id");
  const name =
    stringValue(tool, "name") ??
    stringValue(tool, "title") ??
    stringValue(tool, "toolName") ??
    stringValue(value, "toolName") ??
    "Tool call";
  const detail = detailLines([
    ["tool", name],
    ["request id", stringValue(value, "requestId") ?? stringValue(value, "id")],
    ["call id", stringValue(value, "callId") ?? stringValue(value, "callID")],
    ...recordDetailEntries(value),
    ...(tool !== value ? recordDetailEntries(tool) : []),
    ["raw", stringifyCompact(value, 900)],
  ]);
  return {
    type: "work",
    ...(callId ? { id: callId } : {}),
    label: `Tool call: ${name}`,
    ...(detail ? { detail } : {}),
    status: "started",
  };
}

export function codexItemLabel(rawType: string | null): string | null {
  const type = normalizeItemType(rawType);
  if (!type) return null;
  if (type.includes("agent message") || type.includes("assistant") || type.includes("user")) {
    return null;
  }
  if (type.includes("reasoning") || type.includes("thought")) return null;
  if (type.includes("plan") || type.includes("todo")) return "Plan";
  if (type.includes("command")) return "Command";
  if (type.includes("file change") || type.includes("patch") || type.includes("edit")) {
    return "File change";
  }
  if (type.includes("mcp")) return "MCP tool call";
  if (type.includes("dynamic tool")) return "Tool call";
  if (type.includes("collab")) return "Collab agent";
  if (type.includes("web search")) return "Web search";
  if (type.includes("image")) return "Image view";
  if (type.includes("compact")) return "Context compaction";
  if (type.includes("error")) return "Error";
  return capitalizeWords(type);
}

export function normalizeItemType(raw: string | null): string {
  if (!raw) return "";
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function capitalizeWords(value: string): string {
  return value.replace(/\b\w/gu, (letter) => letter.toUpperCase());
}

export function detailLines(entries: Array<readonly [string, unknown]>): string | undefined {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const [label, value] of entries) {
    const formatted = formatDetailValue(value);
    if (!formatted) continue;
    const line = `${label}: ${formatted}`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

export function recordDetailEntries(record: Record<string, unknown>): Array<readonly [string, unknown]> {
  return [
    ["status", findValue(record, ["status"])],
    ["title", findValue(record, ["title"])],
    ["summary", findValue(record, ["summary", "message", "description"])],
    ["cwd", findValue(record, ["cwd", "directory", "workingDirectory"])],
    ["command", findValue(record, ["command", "cmd"])],
    ["path", findValue(record, ["path", "filePath", "filepath"])],
    ["paths", findValue(record, ["paths", "files", "changedFiles"])],
    ["args", findValue(record, ["args", "arguments", "params", "input"])],
    ["output", findValue(record, ["output", "stdout", "stderr"])],
    ["error", findValue(record, ["error"])],
  ];
}

export function findValue(record: Record<string, unknown>, keys: ReadonlyArray<string>): unknown {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  for (const nestedKey of ["tool", "state", "payload", "item"]) {
    const nested = record[nestedKey];
    if (!isRecord(nested)) continue;
    const value = findValue(nested, keys);
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

export function formatDetailValue(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return value.join(" ");
  }
  return stringifyCompact(value, 600);
}

export function stringifyCompact(value: unknown, maxLength = 160): string | undefined {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
  } catch {
    return undefined;
  }
}

export function executionBlockFromToolOutput(output: string | undefined): SessionCodeBlock | undefined {
  if (!output) return undefined;
  const path = firstXmlTag(output, "path");
  const type = firstXmlTag(output, "type");
  const content = firstXmlTag(output, "content");
  const diff = firstXmlTag(output, "diff") ?? detectUnifiedDiff(output);
  if (diff) {
    return {
      kind: "diff",
      title: path ? `Diff: ${path}` : "Diff",
      ...(path ? { path } : {}),
      ...(type ? { type } : {}),
      filetype: filePathToFenceLanguage(path ?? undefined) || filetypeFromUnifiedDiff(diff),
      content: diff,
    };
  }
  if (!content) return undefined;

  return {
    kind: "code",
    title: path ? `Code: ${path}` : "Code",
    ...(path ? { path } : {}),
    ...(type ? { type } : {}),
    filetype: filePathToFenceLanguage(path),
    content: stripLineNumberPrefixes(content),
  };
}

export function executionBlockFromRecord(
  record: Record<string, unknown>,
  title: string,
): SessionCodeBlock | undefined {
  const changeBlock = executionBlockFromChanges(record, title);
  if (changeBlock) return changeBlock;

  const diff =
    findStringValue(record, ["diff", "patch", "unifiedDiff"]) ??
    detectUnifiedDiff(stringifyCompact(record, 20_000) ?? "");
  if (diff) {
    const path = findStringValue(record, ["path", "filePath", "filepath"]);
    return {
      kind: "diff",
      title,
      ...(path ? { path } : {}),
      filetype: filePathToFenceLanguage(path ?? undefined) || filetypeFromUnifiedDiff(diff),
      content: diff,
    };
  }

  const output = findStringValue(record, ["output", "stdout"]);
  return (
    executionBlockFromToolOutput(output ?? undefined) ??
    executionBlockFromToolArgs(findValue(record, ["args", "arguments", "params", "input"]), title) ??
    executionBlockFromToolArgs(record, title)
  );
}

export function executionBlockFromChanges(
  record: Record<string, unknown>,
  title: string,
): SessionCodeBlock | undefined {
  const changes = record.changes;
  if (!Array.isArray(changes) || changes.length === 0) return undefined;

  const diffs = changes
    .map((change) => diffFromChangeRecord(change))
    .filter((diff): diff is { path: string | null; content: string } => Boolean(diff));
  if (diffs.length === 0) return undefined;

  const firstPath = diffs[0]?.path ?? null;
  const content = diffs.map((diff) => diff.content).join("\n\n");
  return {
    kind: "diff",
    title,
    ...(firstPath ? { path: firstPath } : {}),
    filetype: filePathToFenceLanguage(firstPath ?? undefined) || filetypeFromUnifiedDiff(content),
    content,
  };
}

export function executionBlockFromToolArgs(
  value: unknown,
  title: string | undefined,
): SessionCodeBlock | undefined {
  if (!isRecord(value)) return undefined;

  const explicitDiff = findStringValue(value, ["diff", "patch", "unifiedDiff"]);
  const path = findStringValue(value, [
    "file_path",
    "filePath",
    "filepath",
    "target_file",
    "path",
  ]);
  if (explicitDiff) {
    return {
      kind: "diff",
      title: path ? `Diff: ${path}` : title ?? "Diff",
      ...(path ? { path } : {}),
      filetype: filePathToFenceLanguage(path ?? undefined) || filetypeFromUnifiedDiff(explicitDiff),
      content: explicitDiff,
    };
  }

  const editDiff = diffFromEditArgs(value, path);
  if (editDiff) {
    return {
      kind: "diff",
      title: path ? `Edit: ${path}` : title ?? "Edit",
      ...(path ? { path } : {}),
      filetype: filePathToFenceLanguage(path ?? undefined),
      content: editDiff,
    };
  }

  const content = findStringValue(value, [
    "content",
    "newContent",
    "fileContent",
    "body",
    "text",
  ]);
  if (!content || !isWriteLikeTool(title, value)) return undefined;

  const diff = addedFileDiff(path ?? "generated", content);
  return {
    kind: "diff",
    title: path ? `Write: ${path}` : title ?? "Write",
    ...(path ? { path } : {}),
    filetype: filePathToFenceLanguage(path ?? undefined),
    content: diff,
  };
}

export function diffFromChangeRecord(value: unknown): { path: string | null; content: string } | undefined {
  if (!isRecord(value)) return undefined;

  const path = findStringValue(value, ["path", "filePath", "filepath"]);
  const explicitDiff = findStringValue(value, ["diff", "patch", "unifiedDiff"]);
  if (explicitDiff) {
    return {
      path,
      content: normalizeChangeDiff(path, explicitDiff),
    };
  }

  const content = findStringValue(value, ["content", "newContent", "fileContent", "body", "text"]);
  if (!content) return undefined;
  return {
    path,
    content: addedFileDiff(path ?? "generated", content),
  };
}

export function normalizeChangeDiff(path: string | null, diff: string): string {
  const normalized = diff.trim();
  if (/^(diff --git |--- |\+\+\+ )/mu.test(normalized)) return normalized;
  if (!normalized.startsWith("@@")) return normalized;
  const target = path ?? "changed-file";
  return [`--- a/${target}`, `+++ b/${target}`, normalized].join("\n");
}

export function diffFromEditArgs(record: Record<string, unknown>, path: string | null): string | undefined {
  const oldText = findStringValue(record, [
    "old_string",
    "oldString",
    "oldContent",
    "old",
    "find",
  ]);
  const newText = findStringValue(record, [
    "new_string",
    "newString",
    "newContent",
    "replacement",
    "replace",
  ]);
  if (oldText !== null && newText !== null) {
    return replacementDiff(path ?? "edited", oldText, newText);
  }

  const edits = record.edits ?? record.replacements;
  if (Array.isArray(edits)) {
    const hunks = edits
      .map((edit, index) => {
        if (!isRecord(edit)) return undefined;
        const from = findStringValue(edit, ["old_string", "oldString", "old", "find"]);
        const to = findStringValue(edit, ["new_string", "newString", "replacement", "replace"]);
        return from !== null && to !== null
          ? replacementDiff(path ?? `edit-${index + 1}`, from, to, index > 0)
          : undefined;
      })
      .filter((diff): diff is string => Boolean(diff));
    if (hunks.length > 0) return hunks.join("\n");
  }

  return undefined;
}

export function replacementDiff(
  path: string,
  oldText: string,
  newText: string,
  omitHeader = false,
): string {
  const oldLines = diffLines(oldText);
  const newLines = diffLines(newText);
  return [
    ...(omitHeader ? [] : [`--- a/${path}`, `+++ b/${path}`]),
    `@@ -1,${Math.max(oldLines.length, 1)} +1,${Math.max(newLines.length, 1)} @@`,
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ].join("\n");
}

export function addedFileDiff(path: string, content: string): string {
  const lines = diffLines(content);
  return [
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${Math.max(lines.length, 1)} @@`,
    ...lines.map((line) => `+${line}`),
  ].join("\n");
}

export function diffLines(value: string): string[] {
  const lines = value.replace(/\r\n/gu, "\n").split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines.length > 0 ? lines : [""];
}

export function isWriteLikeTool(title: string | undefined, value: Record<string, unknown>): boolean {
  const name = `${title ?? ""} ${findStringValue(value, ["tool", "name", "title"]) ?? ""}`.toLowerCase();
  return /\b(write|create|edit|replace|update)\b/u.test(name);
}

export function detectUnifiedDiff(value: string): string | undefined {
  const lines = value.split(/\r?\n/gu);
  const start = lines.findIndex(
    (line, index) =>
      line.startsWith("diff --git ") ||
      (line.startsWith("--- ") && lines[index + 1]?.startsWith("+++ ")) ||
      line.startsWith("@@ "),
  );
  if (start < 0) return undefined;
  const diff = lines.slice(start).join("\n").trim();
  return diff.includes("@@") && (/^[-+@ ]/mu.test(diff) || diff.includes("diff --git "))
    ? diff
    : undefined;
}

export function filetypeFromUnifiedDiff(diff: string): string {
  const path =
    /^diff --git a\/(.+?) b\/.+$/mu.exec(diff)?.[1] ??
    /^\+\+\+ b\/(.+)$/mu.exec(diff)?.[1] ??
    /^--- a\/(.+)$/mu.exec(diff)?.[1];
  return filePathToFenceLanguage(path);
}

export function firstXmlTag(value: string, tagName: string): string | undefined {
  const match = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, "u").exec(value);
  return match?.[1]?.trim() || undefined;
}

export function stripLineNumberPrefixes(value: string): string {
  return value.replace(/^\s*\d+:\s?/gmu, "");
}

export function filePathToFenceLanguage(path: string | undefined): string {
  if (!path) return "";
  const lower = path.toLowerCase();
  if (lower.endsWith(".tsx")) return "typescriptreact";
  if (lower.endsWith(".jsx")) return "javascriptreact";
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return "typescript";
  if (
    lower.endsWith(".js") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs") ||
    lower.endsWith(".json")
  ) {
    return "javascript";
  }
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".zig")) return "zig";
  return "";
}

export function normalizeCodexTokenUsage(value: unknown): TokenUsageSnapshot | null {
  const payload = isRecord(value) ? value : null;
  const tokenUsage = isRecord(payload?.tokenUsage)
    ? payload.tokenUsage
    : isRecord(payload?.payload) && isRecord(payload.payload.tokenUsage)
      ? payload.payload.tokenUsage
      : null;
  if (!tokenUsage) return null;

  const total = isRecord(tokenUsage.total) ? tokenUsage.total : null;
  const last = isRecord(tokenUsage.last) ? tokenUsage.last : null;
  const usedTokens = asFinitePositiveNumber(last?.totalTokens);
  if (usedTokens === null) return null;

  const totalProcessedTokens = asFinitePositiveNumber(total?.totalTokens);
  const maxTokens = asFinitePositiveNumber(tokenUsage.modelContextWindow);
  const inputTokens = asFiniteNonNegativeNumber(last?.inputTokens);
  const cachedInputTokens = asFiniteNonNegativeNumber(last?.cachedInputTokens);
  const outputTokens = asFiniteNonNegativeNumber(last?.outputTokens);
  const reasoningOutputTokens = asFiniteNonNegativeNumber(last?.reasoningOutputTokens);

  return {
    usedTokens,
    ...(totalProcessedTokens !== null && totalProcessedTokens > usedTokens
      ? { totalProcessedTokens }
      : {}),
    ...(maxTokens !== null ? { maxTokens } : {}),
    ...(inputTokens !== null ? { inputTokens } : {}),
    ...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
    ...(outputTokens !== null ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== null ? { reasoningOutputTokens } : {}),
    lastUsedTokens: usedTokens,
    compactsAutomatically: true,
  };
}

export function asFinitePositiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

export function asFiniteNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
}

export function commonPrefixLength(left: string, right: string): number {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) {
    index += 1;
  }
  return index;
}

export function suffixPrefixOverlap(text: string, delta: string): number {
  const maxLength = Math.min(text.length, delta.length);
  for (let length = maxLength; length > 0; length -= 1) {
    if (text.endsWith(delta.slice(0, length))) {
      return length;
    }
  }
  return 0;
}

export function mergeOpenCodeAssistantText(
  previousText: string | undefined,
  nextText: string,
): { latestText: string; deltaToEmit: string } {
  const latestText =
    previousText && previousText.length > nextText.length && previousText.startsWith(nextText)
      ? previousText
      : nextText;
  return {
    latestText,
    deltaToEmit: latestText.slice(commonPrefixLength(previousText ?? "", latestText)),
  };
}

export function appendOpenCodeAssistantTextDelta(
  previousText: string,
  delta: string,
): { nextText: string; deltaToEmit: string } {
  const deltaToEmit = delta.slice(suffixPrefixOverlap(previousText, delta));
  return {
    nextText: previousText + deltaToEmit,
    deltaToEmit,
  };
}

export function stringValue(value: unknown, key: string): string | null {
  if (!isRecord(value)) return null;
  const found = value[key];
  return typeof found === "string" && found.length > 0 ? found : null;
}

export function openCodeEventInfo(event: Record<string, unknown>): Record<string, unknown> | null {
  const properties = isRecord(event.properties) ? event.properties : event;
  return isRecord(properties.info) ? properties.info : null;
}

export function openCodeRole(value: unknown): "user" | "assistant" | undefined {
  const role = stringValue(value, "role");
  return role === "user" || role === "assistant" ? role : undefined;
}

export function openCodeEventPart(event: Record<string, unknown>): OpenCodeCliPart | null {
  const properties = isRecord(event.properties) ? event.properties : event;
  const part = isRecord(properties.part) ? properties.part : properties;
  const id = stringValue(part, "id") ?? stringValue(part, "partID") ?? stringValue(part, "partId");
  if (!id) return null;

  const state = isRecord(part.state)
    ? {
        ...(typeof part.state.status === "string" ? { status: part.state.status } : {}),
        ...(typeof part.state.title === "string" ? { title: part.state.title } : {}),
        ...(typeof part.state.output === "string" ? { output: part.state.output } : {}),
        ...(typeof part.state.error === "string" ? { error: part.state.error } : {}),
      }
    : undefined;

  return {
    id,
    ...(stringValue(part, "messageID") ? { messageID: stringValue(part, "messageID")! } : {}),
    ...(stringValue(part, "messageId") ? { messageId: stringValue(part, "messageId")! } : {}),
    ...(stringValue(part, "callID") ? { callID: stringValue(part, "callID")! } : {}),
    ...(stringValue(part, "callId") ? { callId: stringValue(part, "callId")! } : {}),
    ...(stringValue(part, "type") ? { type: stringValue(part, "type")! } : {}),
    ...(stringValue(part, "tool") ? { tool: stringValue(part, "tool")! } : {}),
    ...(stringValue(part, "text") ? { text: stringValue(part, "text")! } : {}),
    ...(part.args !== undefined ? { args: part.args } : {}),
    ...(part.input !== undefined ? { input: part.input } : {}),
    ...(part.params !== undefined ? { params: part.params } : {}),
    ...(state ? { state } : {}),
  };
}

export function openCodePartMessageId(part: OpenCodeCliPart): string | undefined {
  return part.messageID ?? part.messageId;
}

export function isOpenCodeTextPart(part: OpenCodeCliPart): boolean {
  return part.type === "text" || part.type === "reasoning";
}

export function textFromOpenCodePart(part: OpenCodeCliPart): string | undefined {
  return isOpenCodeTextPart(part) ? part.text : undefined;
}

export function openCodeStreamForPart(part: OpenCodeCliPart | undefined): SessionStreamKind {
  return part?.type === "reasoning" ? "thinking" : "assistant";
}

export function openCodeToolWorkEvent(part: OpenCodeCliPart): SessionEvent {
  const rawStatus = part.state?.status;
  const status =
    rawStatus === "completed"
      ? "completed"
      : rawStatus === "error"
        ? "failed"
        : rawStatus === "running"
          ? "running"
          : "started";
  const toolArgs = part.args ?? part.input ?? part.params;
  const code =
    executionBlockFromToolOutput(part.state?.output) ??
    executionBlockFromToolArgs(toolArgs, part.state?.title ?? part.tool);
  return {
    type: "work",
    id: part.callID ?? part.callId ?? part.id,
    label: `Tool call: ${part.state?.title ?? part.tool ?? "unknown"}`,
    ...(code ? { code } : {}),
    detail: code
      ? detailLines([
          ["part id", part.id],
          ["call id", part.callID ?? part.callId],
          ["tool", part.tool],
          ["state", rawStatus],
          ["title", part.state?.title],
          ["args", toolArgs],
          ["error", part.state?.error],
        ])
      : detailLines([
          ["part id", part.id],
          ["call id", part.callID ?? part.callId],
          ["tool", part.tool],
          ["state", rawStatus],
          ["title", part.state?.title],
          ["args", toolArgs],
          ["output", part.state?.output],
          ["error", part.state?.error],
        ]),
    status,
  };
}

export function isAssistantTextShape(event: Record<string, unknown>): boolean {
  const properties = isRecord(event.properties) ? event.properties : event;
  const role =
    openCodeRole(properties) ?? openCodeRole(properties.message) ?? openCodeRole(properties.info);
  return role === "assistant";
}

export function openCodeSessionStatus(event: Record<string, unknown>): string | null {
  const properties = isRecord(event.properties) ? event.properties : event;
  const status = isRecord(properties.status) ? properties.status : properties;
  return stringValue(status, "type");
}

export function isOpenCodeEventForSession(event: unknown, sessionId: string): event is Record<string, unknown> {
  if (!isRecord(event)) return false;
  const eventSessionId = findStringValue(event, ["sessionID", "sessionId"]);
  return eventSessionId === sessionId;
}

export function openCodeEventStatusType(event: unknown): string | null {
  if (!isRecord(event)) return null;
  return openCodeSessionStatus(event);
}

export function openCodeEventErrorMessage(event: unknown): string {
  if (!isRecord(event)) return "OpenCode error";
  const properties = isRecord(event.properties) ? event.properties : event;
  const error = isRecord(properties.error) ? properties.error : null;
  const data = isRecord(error?.data) ? error.data : null;
  return (
    stringValue(data, "message") ??
    stringValue(error, "message") ??
    stringValue(error, "name") ??
    "OpenCode error"
  );
}

export function extractOpenCodePartTokenUsage(value: unknown): TokenUsageSnapshot | null {
  if (!isRecord(value)) return null;
  const part = isRecord(value.part)
    ? value.part
    : isRecord(value.properties) && isRecord(value.properties.part)
      ? value.properties.part
      : null;
  const tokens = isRecord(part?.tokens) ? part.tokens : null;
  if (!tokens) return null;

  const inputTokens = asFiniteNonNegativeNumber(tokens.input);
  const outputTokens = asFiniteNonNegativeNumber(tokens.output);
  const reasoningOutputTokens = asFiniteNonNegativeNumber(tokens.reasoning);
  const totalTokens =
    asFinitePositiveNumber(tokens.total) ??
    (inputTokens !== null || outputTokens !== null || reasoningOutputTokens !== null
      ? (inputTokens ?? 0) + (outputTokens ?? 0) + (reasoningOutputTokens ?? 0)
      : null);
  if (totalTokens === null || totalTokens <= 0) return null;

  return {
    usedTokens: totalTokens,
    ...(inputTokens !== null ? { inputTokens } : {}),
    ...(outputTokens !== null ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== null ? { reasoningOutputTokens } : {}),
    lastUsedTokens: totalTokens,
  };
}

export function extractLooseOpenCodeDelta(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const type = stringValue(value, "type");
  if (type !== "session.next.text.delta") return null;
  const properties = isRecord(value.properties) ? value.properties : value;
  return stringValue(properties, "delta");
}

export function extractOpenCodeCompaction(
  value: unknown,
): { automatic?: boolean; overflow?: boolean } | null {
  if (!isRecord(value)) return null;
  const type = typeof value.type === "string" ? value.type : "";
  const properties = isRecord(value.properties) ? value.properties : value;

  if (type === "session.compacted") {
    return { automatic: true };
  }

  const part = isRecord(properties.part) ? properties.part : properties;
  if (part.type === "compaction") {
    return {
      automatic: typeof part.auto === "boolean" ? part.auto : undefined,
      overflow: typeof part.overflow === "boolean" ? part.overflow : undefined,
    };
  }

  const info = isRecord(properties.info) ? properties.info : null;
  const time = isRecord(info?.time) ? info.time : null;
  if (typeof time?.compacted === "number") return { automatic: true };

  return null;
}

export function isOpenCodeCompacting(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const properties = isRecord(value.properties) ? value.properties : value;
  const info = isRecord(properties.info) ? properties.info : null;
  const time = isRecord(info?.time) ? info.time : null;
  return typeof time?.compacting === "number" && typeof time.compacted !== "number";
}

export function parseOpenCodeModel(
  slug: string,
): { providerId: string; modelId: string } | null {
  const separator = slug.indexOf("/");
  if (separator <= 0 || separator === slug.length - 1) return null;
  return {
    providerId: slug.slice(0, separator),
    modelId: slug.slice(separator + 1),
  };
}

export async function waitForOpenCodeServerUrl(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let stdout = "";

  const timeout = new Promise<never>((_, reject) => {
    setTimeout(() => {
      reject(new Error("Timed out waiting for OpenCode server start."));
    }, 5_000);
  });

  const read = (async () => {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      stdout += decoder.decode(chunk.value, { stream: true });
      const url = parseOpenCodeServerUrl(stdout);
      if (url) {
        return url;
      }
    }
    throw new Error("OpenCode server exited before reporting its URL.");
  })();

  return Promise.race([read, timeout]);
}

export function parseOpenCodeServerUrl(output: string): string | null {
  for (const line of output.split(/\r?\n/g)) {
    if (!line.startsWith("opencode server listening")) continue;
    const match = /on\s+(https?:\/\/[^\s]+)/u.exec(line);
    if (match?.[1]) return match[1];
  }
  return null;
}

export function extractOpenCodeDelta(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const type = typeof value.type === "string" ? value.type : "";
  const properties = isRecord(value.properties) ? value.properties : value;

  if (type === "text") {
    const text = findStringValue(value, ["text"]);
    if (text) return text;
  }

  if (type === "message.part.delta") {
    const delta = findStringValue(properties, ["delta", "text"]);
    if (delta) return delta;
  }

  if (type === "message.part.updated" || type === "message.updated") {
    const role = findStringValue(properties, ["role"]);
    if (role && role !== "assistant") return null;
    const text = findStringValue(properties, ["text", "content"]);
    if (text) return text;
  }

  const text = findStringValue(value, ["delta"]);
  return text;
}

export function fallbackOpenCodeText(raw: string): string {
  const chunks: string[] = [];
  for (const line of raw.split(/\r?\n/g)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      const delta = extractOpenCodeDelta(parsed);
      if (delta) chunks.push(delta);
    } catch {
      chunks.push(trimmed);
    }
  }
  return chunks.join(chunks.length > 1 ? "\n" : "");
}

export function extractGenericTokenUsage(value: unknown): TokenUsageSnapshot | null {
  if (!isRecord(value)) return null;
  const usage = isRecord(value.usage)
    ? value.usage
    : isRecord(value.properties) && isRecord(value.properties.usage)
      ? value.properties.usage
      : null;
  if (!usage) return null;

  const inputTokens =
    asFiniteNonNegativeNumber(usage.inputTokens) ??
    asFiniteNonNegativeNumber(usage.input_tokens) ??
    asFiniteNonNegativeNumber(usage.promptTokens) ??
    asFiniteNonNegativeNumber(usage.prompt_tokens);
  const outputTokens =
    asFiniteNonNegativeNumber(usage.outputTokens) ??
    asFiniteNonNegativeNumber(usage.output_tokens) ??
    asFiniteNonNegativeNumber(usage.completionTokens) ??
    asFiniteNonNegativeNumber(usage.completion_tokens);
  const reasoningOutputTokens =
    asFiniteNonNegativeNumber(usage.reasoningOutputTokens) ??
    asFiniteNonNegativeNumber(usage.reasoning_output_tokens);
  const totalTokens =
    asFinitePositiveNumber(usage.totalTokens) ??
    asFinitePositiveNumber(usage.total_tokens) ??
    asFinitePositiveNumber(usage.total) ??
    (inputTokens !== null || outputTokens !== null || reasoningOutputTokens !== null
      ? (inputTokens ?? 0) + (outputTokens ?? 0) + (reasoningOutputTokens ?? 0)
      : null);
  if (totalTokens === null || totalTokens <= 0) return null;

  const maxTokens =
    asFinitePositiveNumber(usage.maxTokens) ??
    asFinitePositiveNumber(usage.max_tokens) ??
    asFinitePositiveNumber(usage.contextWindow) ??
    asFinitePositiveNumber(usage.context_window);
  const totalProcessedTokens =
    asFinitePositiveNumber(usage.totalProcessedTokens) ??
    asFinitePositiveNumber(usage.total_processed_tokens);

  return {
    usedTokens: totalTokens,
    ...(totalProcessedTokens !== null && totalProcessedTokens > totalTokens
      ? { totalProcessedTokens }
      : {}),
    ...(maxTokens !== null ? { maxTokens } : {}),
    ...(inputTokens !== null ? { inputTokens } : {}),
    ...(outputTokens !== null ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== null ? { reasoningOutputTokens } : {}),
    lastUsedTokens: totalTokens,
  };
}

export function findStringValue(value: unknown, keys: ReadonlyArray<string>): string | null {
  if (!isRecord(value)) return null;
  for (const key of keys) {
    const found = value[key];
    if (typeof found === "string" && found.length > 0) {
      return found;
    }
  }
  for (const nestedKey of ["properties", "session", "info", "part", "message", "item", "tool", "state", "payload", "result"]) {
    const nested = value[nestedKey];
    const found = findStringValue(nested, keys);
    if (found) return found;
  }
  return null;
}
