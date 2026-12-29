import { requestControllerApiJson } from "./api.js";
import { messageSpeaker } from "./message-speaker.js";
import { resolveSpaceId } from "./space-id.js";
import { shownPath } from "./terminal-text.js";

type ReadOptions = {
  controllerUrl?: string;
  accessToken?: string;
  json?: boolean;
  includeThreads?: boolean;
  fromSpace?: string;
  limit?: number;
  cursor?: string;
};

type SharedChat = {
  citation?: string;
  readAt?: string;
  conversationId: string;
  title: string | null;
  updatedAt: string;
  lastRunStatus: string | null;
  messages: { role: "user" | "assistant"; speaker?: unknown; content: string; createdAt: string; truncated?: boolean }[];
  messagesTruncated?: boolean;
  nextCursor?: string;
};

type SharedChats = {
  viewerName?: string;
  readAt?: string;
  spaces: { projectId: string; name: string; chats: SharedChat[]; nextCursor?: string }[];
  localChats?: SharedChat[];
  localNextCursor?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR = /^[A-Za-z0-9_-]{1,256}$/;

// Only format the target. At delivery the controller checks access and supplies the title.
export function chatCitation(conversationId: string): string {
  if (!UUID.test(conversationId)) throw new Error("conversationId must be a UUID.");
  return `[[conversation:${conversationId}]]`;
}

function readQuery({ includeThreads, fromSpace, cursor, limit }: ReadOptions): string[] {
  if (includeThreads) throw new Error("Connected reads cannot include child threads.");
  if (fromSpace !== undefined && !UUID.test(fromSpace)) throw new Error("--from-space requires a space UUID.");
  const query = [];
  if (cursor !== undefined) {
    if (!fromSpace || !CURSOR.test(cursor)) throw new Error("--cursor requires --from-space and a returned page cursor.");
    query.push(`cursor=${cursor}`);
  }
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new Error("--limit must be an integer from 1 to 25 for connected reads.");
    query.push(`limit=${limit}`);
  }
  return query;
}

const invalid = new Error("Invalid connected conversation data from controller.");

function readCursor(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !CURSOR.test(value)) throw invalid;
  return value;
}

// Older controllers leave the runtime clock as the only available snapshot.
function readClock(value?: string): string {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw invalid;
  return value;
}

// Only print evidence fields, even if a future controller adds other metadata.
function readChat(chat: SharedChat, paged: boolean) {
  if (typeof chat?.conversationId !== "string" || !UUID.test(chat.conversationId) ||
      !(chat.title === null || typeof chat.title === "string") ||
      typeof chat.updatedAt !== "string" || !(chat.lastRunStatus === null || typeof chat.lastRunStatus === "string") ||
      !Array.isArray(chat.messages)) throw invalid;
  const messages = chat.messages.map(message => {
    if ((message?.role !== "user" && message?.role !== "assistant") ||
        typeof message.content !== "string" || typeof message.createdAt !== "string") throw invalid;
    if (paged && message.truncated !== undefined && typeof message.truncated !== "boolean") throw invalid;
    return {
      role: message.role,
      speaker: messageSpeaker(message.role, message.speaker),
      content: message.content,
      createdAt: message.createdAt,
      truncated: paged ? message.truncated : undefined,
    };
  });
  const { conversationId, title, updatedAt, lastRunStatus } = chat;
  const messagesTruncated = paged ? chat.messagesTruncated : undefined;
  if (messagesTruncated !== undefined && typeof messagesTruncated !== "boolean") throw invalid;
  // Only accept a compact citation encoding this exact chat. An older
  // controller still gets a conventional full UUID.
  const compact = `[[conversation:~${Buffer.from(conversationId.replace(/-/g, ""), "hex").toString("base64url")}]]`;
  const citation = chat.citation === compact ? compact : chatCitation(conversationId);
  return {
    conversationId, citation: paged ? citation : undefined,
    title, updatedAt, lastRunStatus, messages, messagesTruncated,
  };
}

export async function connectionsBriefing(options: ReadOptions & { space?: string }): Promise<void> {
  const source = resolveSpaceId(options.space, {
    missing: "No space configured. Pass --space, set SPACE_ID, or run `instafy space init`.",
  });
  await listConnectedConversations(source, options, "briefing");
}

// A command can lose the middle of a large result, including whole spaces.
// Keep every chat and cursor discoverable. Trade preview length, then older
// excerpts, for room. Targeted reads and the legacy response stay unchanged.
function connectedOverview(page: SharedChats): string {
  const budget = 24 * 1024;
  let json = JSON.stringify(page);
  if (Buffer.byteLength(json) <= budget) return json;
  const chats = page.spaces.flatMap(space => space.chats).concat(page.localChats ?? []);
  for (const chat of chats) {
    for (const message of chat.messages) {
      const text = Array.from(message.content);
      if (text.length > 128) {
        message.content = text.slice(0, 128).join("");
        message.truncated = true;
      }
    }
  }
  json = JSON.stringify(page);
  if (Buffer.byteLength(json) <= budget) return json;
  for (const chat of chats) {
    if (chat.messages.length <= 1) continue;
    chat.messages = chat.messages.slice(-1);
    chat.messagesTruncated = true;
  }
  return JSON.stringify(page);
}

export async function listConnectedConversations(
  source: string,
  options: ReadOptions,
  endpoint: "conversations" | "briefing" = "conversations",
): Promise<void> {
  const paged = endpoint === "conversations";
  const query = readQuery(options);
  const target = options.fromSpace?.toLowerCase();
  if (target) query.push(`targetProjectId=${target}`);
  const result = await requestControllerApiJson<SharedChats>({
    method: "GET",
    path: `/projects/${encodeURIComponent(source)}/connections/${endpoint}`,
    query,
    controllerUrl: options.controllerUrl,
    accessToken: options.accessToken,
  });
  function readChats(chats: SharedChat[]) {
    if (!Array.isArray(chats)) throw invalid;
    return chats.map(chat => readChat(chat, paged));
  }

  if (!Array.isArray(result?.spaces)) throw invalid;
  const spaces = result.spaces.map(space => {
    if (typeof space?.projectId !== "string" || !UUID.test(space.projectId) ||
        typeof space.name !== "string") throw invalid;
    const nextCursor = paged ? readCursor(space.nextCursor) : undefined;
    return { projectId: space.projectId, name: space.name, chats: readChats(space.chats), nextCursor };
  });
  const localChats = result.localChats === undefined ? undefined : readChats(result.localChats);
  const localNextCursor = paged ? readCursor(result.localNextCursor) : undefined;
  if (localNextCursor && !localChats) throw invalid;
  if (target && (target === source.toLowerCase()
    ? !localChats || spaces.length !== 0
    : localChats || spaces.length !== 1 || spaces[0].projectId.toLowerCase() !== target)) throw invalid;

  if (options.json) {
    const viewerName = paged && !target ? result.viewerName : undefined;
    if (viewerName !== undefined && typeof viewerName !== "string") throw invalid;
    const page = { readAt: paged ? readClock(result.readAt) : undefined, viewerName, spaces, localChats, localNextCursor };
    console.log(paged && !target ? connectedOverview(page) : JSON.stringify(page));
    return;
  }
  if (paged && localChats) spaces.unshift({ name: "This space", projectId: source, chats: localChats, nextCursor: localNextCursor });
  if (!spaces.length) console.log("No connected spaces available to this session.");
  for (const space of spaces) {
    console.log(shownPath(space.name));
    if (!space.chats.length) console.log("  No recent shared chats available.");
    for (const chat of space.chats) {
      const status = chat.lastRunStatus ? ` (${chat.lastRunStatus})` : "";
      console.log(shownPath(`  ${chat.title || "Untitled chat"}${status} · ${chat.updatedAt}`));
    }
    if (space.nextCursor) console.log("  Older chats available. Use --json for the next cursor.");
  }
}

export async function showConnectedConversation(
  source: string,
  options: ReadOptions & { target?: string; transcript?: boolean },
): Promise<void> {
  if (options.transcript) throw new Error("--transcript is for local conversations only.");
  const query = readQuery(options);
  if (!options.fromSpace || !options.target || !UUID.test(options.target)) {
    throw new Error("Pass an explicit conversation UUID with --from-space.");
  }
  const result = await requestControllerApiJson<SharedChat>({
    method: "GET",
    path: `/projects/${encodeURIComponent(source)}/connections/${options.fromSpace}/chats/${options.target}/messages`,
    query,
    controllerUrl: options.controllerUrl,
    accessToken: options.accessToken,
  });
  const chat = readChat(result, true);
  if (chat.conversationId.toLowerCase() !== options.target.toLowerCase()) throw invalid;
  const nextCursor = readCursor(result.nextCursor);
  if (options.json) {
    console.log(JSON.stringify({ readAt: readClock(result.readAt), ...chat, nextCursor }));
    return;
  }
  console.log(shownPath(chat.title || "Untitled chat"));
  if (nextCursor) console.log("Older messages available. Use --json for the next cursor.");
  for (const message of chat.messages) {
    const label = message.speaker ?? message.role;
    console.log(shownPath(`${message.createdAt} ${label} · ${message.content}${message.truncated ? "…" : ""}`));
  }
}
