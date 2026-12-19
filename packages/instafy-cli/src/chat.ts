import { requestControllerApiJson } from "./api.js";
import { conversationIdFromEnvironment, isUuid } from "./conversations.js";
import { resolveSpaceId } from "./space-id.js";

type ChatCommonOptions = {
  controllerUrl?: string;
  accessToken?: string;
  timeoutMs?: number;
  pollMs?: number;
};

export type ChatPromptOptions = ChatCommonOptions & {
  prompt: string;
  project?: string;
  conversation?: string;
  runtime?: "current" | "separate";
  minCpuCores?: string;
  minMemoryMiB?: string;
  intent?: string;
  wait?: boolean;
  json?: boolean;
  acceptStatusReply?: boolean;
};

type DispatchResponse = {
  runId?: string | null;
  promptId?: string | null;
  status?: string | null;
  conversationId?: string | null;
};

type ConversationMessage = {
  id: string;
  run_id?: string | null;
  runId?: string | null;
  role: string;
  content: string;
  metadata?: Record<string, unknown> | null;
  created_at?: string;
  createdAt?: string;
};

type ConversationMessagesPage = {
  messages?: ConversationMessage[];
  nextCursor?: string | null;
  hasMore?: boolean;
};

type RunSnapshot = {
  id: string;
  conversation_id?: string | null;
  status: string;
  metadata?: Record<string, unknown> | null;
};

function resolveProjectId(rawProject: string | undefined): string {
  return resolveSpaceId(rawProject, {
    missing: "No space configured. Pass --space, set SPACE_ID, or run `instafy space init`.",
  });
}

function normalizePrompt(prompt: string): string {
  const value = prompt.trim();
  if (!value) {
    throw new Error("Prompt cannot be empty.");
  }
  return value;
}

function extractMentionedAgentHandles(prompt: string): string[] {
  const seen = new Set<string>();
  const handles: string[] = [];
  const matcher = /(^|[^A-Za-z0-9_.-])@([A-Za-z0-9][A-Za-z0-9_-]{0,19})(?![A-Za-z0-9_-])/g;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(prompt)) !== null) {
    const raw = match[2]?.trim().toLowerCase();
    if (!raw || seen.has(raw)) {
      continue;
    }
    seen.add(raw);
    handles.push(raw);
  }
  return handles;
}

function buildPromptMetadata(mentionedHandles: string[], intent: string): Record<string, unknown> {
  // Match Studio's interactive-chat contract: a normal chat may update the
  // workspace, but it does not have to. File-changing prompts still use
  // runtimeExpectations.workspaceFileChanges when a mutation is required.
  // Terminal-command dispatches intentionally retain their read-only policy.
  const metadata: Record<string, unknown> =
    intent.toLowerCase() === "terminal_command" ? {} : { writeIntent: true };
  if (mentionedHandles.length === 0) {
    return metadata;
  }
  metadata.agentSelection = {
    active: mentionedHandles,
    mentions: mentionedHandles,
  };
  return metadata;
}

function normalizeBooleanEnv(value: string | undefined): boolean | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return null;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return null;
}

function isRuntimeJobEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  const runtimeId = env["RUNTIME_ID"]?.trim();
  const conversationId = env["INSTAFY_CONVERSATION_ID"]?.trim() || env["CONVERSATION_ID"]?.trim();
  const controllerToken = env["CONTROLLER_ACCESS_TOKEN"]?.trim();
  return Boolean(runtimeId && conversationId && controllerToken);
}

function resolveDefaultWait(): boolean {
  const explicit = normalizeBooleanEnv(process.env["INSTAFY_CHAT_WAIT_BY_DEFAULT"]);
  if (explicit !== null) {
    return explicit;
  }
  return !isRuntimeJobEnvironment();
}

function resourceMinimum(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 4_294_967_295) {
    throw new Error(`${flag} must be a whole number from 1 to 4294967295.`);
  }
  return Number(value);
}

function messagePlacement(options: ChatPromptOptions, mentionedHandles: string[], intent: string) {
  const { runtime, minCpuCores, minMemoryMiB } = options;
  if (runtime === undefined && minCpuCores === undefined && minMemoryMiB === undefined) return undefined;
  if (intent !== "feature") {
    throw new Error("Runtime placement is available only for ordinary chat messages (--intent feature).");
  }
  if (mentionedHandles.length > 1) {
    throw new Error("Send to one agent at a time when choosing a runtime.");
  }
  if (runtime === "current" && options.wait !== false) {
    throw new Error("Use --no-wait with --runtime current. Waiting can block the runtime needed to start the next job.");
  }
  return {
    runtime,
    minCpuCores: resourceMinimum("--min-cpu-cores", minCpuCores),
    minMemoryMiB: resourceMinimum("--min-memory-mib", minMemoryMiB),
  };
}

function normalizeTimeoutMs(timeoutMs: number | undefined): number {
  if (!Number.isFinite(timeoutMs as number)) {
    return 120_000;
  }
  return Math.max(1_000, Math.trunc(timeoutMs as number));
}

function normalizePollMs(pollMs: number | undefined): number {
  if (!Number.isFinite(pollMs as number)) {
    return 1_000;
  }
  return Math.max(250, Math.trunc(pollMs as number));
}

function metadataMessageType(metadata: Record<string, unknown> | null | undefined): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const direct = metadata["messageType"] ?? metadata["message_type"];
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim().toLowerCase();
  }
  return null;
}

function looksLikeJsonObjectReply(content: string | null | undefined): boolean {
  const trimmed = (content ?? "").trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return true;
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    const inner = fenceMatch[1]?.trim() ?? "";
    return inner.startsWith("{") && inner.endsWith("}");
  }
  return false;
}

function isTerminalStatus(status: string | null | undefined): boolean {
  const normalized = (status ?? "").trim().toLowerCase();
  return [
    "completed",
    "complete",
    "failed",
    "error",
    "errored",
    "cancelled",
    "canceled",
    "ready",
    "succeeded",
  ].includes(normalized);
}

function isSuccessfulTerminalStatus(status: string | null | undefined): boolean {
  const normalized = (status ?? "").trim().toLowerCase();
  return ["completed", "complete", "ready", "succeeded"].includes(normalized);
}

function messageRunId(message: ConversationMessage): string | null {
  const raw = message.runId ?? message.run_id ?? null;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function isAssistantReplyCandidate(
  message: ConversationMessage,
  runId: string | null,
  options?: { acceptStatusReply?: boolean },
): boolean {
  if ((message.role ?? "").toLowerCase() !== "assistant") return false;
  if (runId && messageRunId(message) !== runId) return false;
  const type = metadataMessageType(message.metadata ?? null);
  if (options?.acceptStatusReply && type === "status") {
    return typeof message.content === "string" && looksLikeJsonObjectReply(message.content);
  }
  if (
    type &&
    [
      "token_usage",
      "command_execution",
      "mcp_tool_call",
      "plan_update",
      "learn_router",
      "integration_request",
      "status",
      "activity",
      "thread_update",
    ].includes(type)
  ) {
    return false;
  }
  return typeof message.content === "string" && message.content.trim().length > 0;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function dispatchPrompt(options: ChatPromptOptions): Promise<{
  conversationId: string;
  runId: string | null;
  promptId: string | null;
  status: string | null;
}> {
  const prompt = normalizePrompt(options.prompt);
  const intent = options.intent?.trim() || "feature";
  const mentionedHandles = extractMentionedAgentHandles(prompt);
  const placement = messagePlacement(options, mentionedHandles, intent);
  const conversationId = options.conversation?.trim() ?? (placement ? conversationIdFromEnvironment() : null);
  if (placement && (!conversationId || !isUuid(conversationId))) {
    throw new Error("Runtime placement requires an existing conversation. Pass --conversation <uuid>.");
  }
  const payload = {
    promptText: prompt,
    intent,
    metadata: buildPromptMetadata(mentionedHandles, intent),
    placement,
  };

  if (conversationId) {
    // Older controllers can ignore unrecognized body fields. Only the dedicated
    // route guarantees the placement is enforced, so never retry as a plain send.
    const path = `/conversations/${encodeURIComponent(conversationId)}/messages`;
    const response = await requestControllerApiJson<DispatchResponse>({
      method: "POST",
      path: placement ? `${path}/placed` : path,
      controllerUrl: options.controllerUrl,
      accessToken: options.accessToken,
      jsonBody: payload,
    });
    if (placement && !response.runId?.trim()) {
      throw new Error("No run was confirmed. Check the conversation before retrying with the same requirements.");
    }
    return {
      conversationId: response.conversationId?.trim() || conversationId,
      runId: response.runId?.trim() || null,
      promptId: response.promptId?.trim() || null,
      status: response.status?.trim() || null,
    };
  }

  const projectId = resolveProjectId(options.project);
  const response = await requestControllerApiJson<DispatchResponse>({
    method: "POST",
    path: `/projects/${encodeURIComponent(projectId)}/conversations`,
    controllerUrl: options.controllerUrl,
    accessToken: options.accessToken,
    jsonBody: payload,
  });
  const newConversationId = response.conversationId?.trim();
  if (!newConversationId) {
    throw new Error("Conversation creation response missing conversationId.");
  }
  return {
    conversationId: newConversationId,
    runId: response.runId?.trim() || null,
    promptId: response.promptId?.trim() || null,
    status: response.status?.trim() || null,
  };
}

async function pollRunStatus(
  conversationId: string,
  runId: string,
  options: ChatCommonOptions,
): Promise<RunSnapshot | null> {
  const runs = await requestControllerApiJson<RunSnapshot[]>({
    method: "GET",
    path: `/conversations/${encodeURIComponent(conversationId)}/runs`,
    controllerUrl: options.controllerUrl,
    accessToken: options.accessToken,
    query: ["limit=100"],
  });
  return Array.isArray(runs)
    ? runs.find((run) => typeof run?.id === "string" && run.id === runId) ?? null
    : null;
}

function fetchConversationPage(
  conversationId: string,
  options: ChatCommonOptions,
  cursor?: string,
  limit = 200,
) {
  return requestControllerApiJson<ConversationMessagesPage>({
    method: "GET",
    path: `/conversations/${encodeURIComponent(conversationId)}/messages`,
    controllerUrl: options.controllerUrl,
    accessToken: options.accessToken,
    query: cursor ? [`limit=${limit}`, `cursor=${cursor}`] : [`limit=${limit}`],
  });
}

async function fetchConversationMessages(
  conversationId: string,
  options: ChatCommonOptions,
): Promise<ConversationMessage[]> {
  const page = await fetchConversationPage(conversationId, options);
  return Array.isArray(page?.messages) ? page.messages : [];
}

function findLatestAssistantReply(
  messages: ConversationMessage[],
  runId: string | null,
  options?: { acceptStatusReply?: boolean },
): ConversationMessage | null {
  if (options?.acceptStatusReply) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (!message || (message.role ?? "").toLowerCase() !== "assistant") continue;
      if (runId && messageRunId(message) !== runId) continue;
      const type = metadataMessageType(message.metadata ?? null);
      if (type === "status" && typeof message.content === "string" && looksLikeJsonObjectReply(message.content)) {
        return message;
      }
    }
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && isAssistantReplyCandidate(message, runId, options)) {
      return message;
    }
  }
  return null;
}

export class ResearchRunFailed extends Error {}

// A finding must come from a successful run. Streaming replies, including a
// partial answer just before cancellation, cannot unblock dependent tasks.
export async function researchReply(
  conversationId: string, runId: string, options: ChatCommonOptions,
  validate?: (metadata: Record<string, unknown>) => void,
  observer?: { due: boolean; observe: (run: RunSnapshot, messages: ConversationMessage[]) => void },
) {
  let run = await pollRunStatus(conversationId, runId, options);
  if (!run) {
    // A saved decision can predate the conversation's bounded list of runs.
    const runs = await requestControllerApiJson<RunSnapshot[]>({
      method: "GET", path: "/runs", query: [`runId=${runId}`],
      controllerUrl: options.controllerUrl, accessToken: options.accessToken,
    });
    run = Array.isArray(runs)
      ? runs.find(r => r?.id === runId && r.conversation_id === conversationId) ?? null
      : null;
  }
  if (!run) throw new Error(`Cannot find research run ${runId}.`);
  if (run.status !== "success" && !isSuccessfulTerminalStatus(run.status)) {
    if (isTerminalStatus(run.status) || run.status === "expired") {
      throw new ResearchRunFailed(`Research run ${runId} did not succeed. Inspect the run before starting a new study.`);
    }
    if (observer?.due && run.status === "in_progress" && run.conversation_id === conversationId) {
      const page = await fetchConversationPage(conversationId, options, undefined, 24);
      if (Array.isArray(page?.messages)) observer.observe(run, page.messages);
    }
    return null;
  }
  // Pages arrive newest first. Even a controller alert about runtime
  // placement can share this run ID and the assistant role.
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchConversationPage(conversationId, options, cursor);
    const messages = Array.isArray(page?.messages) ? page.messages : [];
    const reply = messages.find(message =>
      message.metadata?.source === "agent" && message.metadata?.outcome === "succeeded" &&
      !message.metadata?.kind && isAssistantReplyCandidate(message, runId));
    if (reply) {
      validate?.(reply.metadata!);
      // The last update may arrive between our previous poll and completion.
      if (observer && run.conversation_id === conversationId) observer.observe(run, messages);
      return reply.content;
    }
    if (!page?.hasMore) throw new Error(`Research run ${runId} has no final answer.`);
    cursor = page.nextCursor;
    if (typeof cursor !== "string" || !isUuid(cursor) || seen.has(cursor)) {
      throw new Error("Invalid research message cursor.");
    }
    seen.add(cursor);
  }
}

async function waitForAssistantReply(
  conversationId: string,
  runId: string | null,
  options: ChatCommonOptions & { acceptStatusReply?: boolean },
): Promise<{ runStatus: string | null; assistant: ConversationMessage | null }> {
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
  const pollMs = normalizePollMs(options.pollMs);
  const deadline = Date.now() + timeoutMs;
  let lastStatus: string | null = null;

  while (Date.now() < deadline) {
    const messages = await fetchConversationMessages(conversationId, options);
    const assistant = findLatestAssistantReply(messages, runId, options);
    if (assistant) {
      return { runStatus: lastStatus, assistant };
    }

    if (runId) {
      const run = await pollRunStatus(conversationId, runId, options);
      lastStatus = run?.status ?? lastStatus;
      if (run && isTerminalStatus(run.status)) {
        break;
      }
    }

    await sleep(pollMs);
  }

  const finalMessages = await fetchConversationMessages(conversationId, options);
  const assistant = findLatestAssistantReply(finalMessages, runId, options);
  return { runStatus: lastStatus, assistant };
}

export async function chatPrompt(options: ChatPromptOptions): Promise<void> {
  const dispatched = await dispatchPrompt(options);
  const shouldWait = options.wait ?? resolveDefaultWait();
  if (!shouldWait) {
    const payload = {
      conversationId: dispatched.conversationId,
      runId: dispatched.runId,
      promptId: dispatched.promptId,
      status: dispatched.status,
    };
    console.log(options.json ? JSON.stringify(payload, null, 2) : dispatched.conversationId);
    return;
  }

  const waited = await waitForAssistantReply(
    dispatched.conversationId,
    dispatched.runId,
    options,
  );

  if (!waited.assistant) {
    const suffix = waited.runStatus
      ? ` Last observed run status: ${waited.runStatus}.`
      : "";
    throw new Error(
      `Timed out waiting for assistant reply in conversation ${dispatched.conversationId}.${suffix}`,
    );
  }

  const payload = {
    conversationId: dispatched.conversationId,
    runId: dispatched.runId,
    promptId: dispatched.promptId,
    status:
      waited.runStatus ??
      (dispatched.runId ? (isSuccessfulTerminalStatus(waited.runStatus) ? "completed" : dispatched.status) : dispatched.status),
    messageId: waited.assistant.id,
    reply: waited.assistant.content,
  };

  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(waited.assistant.content);
}
