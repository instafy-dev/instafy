import { requestControllerApiJson } from "./api.js";
import { messageSpeaker } from "./message-speaker.js";
import { resolveSpaceId } from "./space-id.js";
import { shownPath } from "./terminal-text.js";

type BriefingOptions = {
  space?: string;
  controllerUrl?: string;
  accessToken?: string;
  json?: boolean;
};

type BriefingChat = {
  conversationId: string;
  title: string | null;
  updatedAt: string;
  lastRunStatus: string | null;
  messages: { role: "user" | "assistant"; speaker?: unknown; content: string; createdAt: string }[];
};

type Briefing = {
  spaces: { projectId: string; name: string; chats: BriefingChat[] }[];
  localChats?: BriefingChat[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function connectionsBriefing(options: BriefingOptions): Promise<void> {
  const source = resolveSpaceId(options.space, {
    missing: "No space configured. Pass --space, set SPACE_ID, or run `instafy space init`.",
  });
  const result = await requestControllerApiJson<Briefing>({
    method: "GET",
    path: `/projects/${encodeURIComponent(source)}/connections/briefing`,
    controllerUrl: options.controllerUrl,
    accessToken: options.accessToken,
  });

  // Only print the evidence fields, even if a future controller adds other metadata.
  const invalid = new Error("Invalid connected space briefing from controller.");
  function readChats(chats: BriefingChat[]) {
    if (!Array.isArray(chats)) throw invalid;
    return chats.map(chat => {
      if (typeof chat?.conversationId !== "string" || !UUID.test(chat.conversationId) ||
          !(chat.title === null || typeof chat.title === "string") ||
          typeof chat.updatedAt !== "string" || !(chat.lastRunStatus === null || typeof chat.lastRunStatus === "string") ||
          !Array.isArray(chat.messages)) throw invalid;
      const messages = chat.messages.map(message => {
        if ((message?.role !== "user" && message?.role !== "assistant") ||
            typeof message.content !== "string" || typeof message.createdAt !== "string") throw invalid;
        return {
          role: message.role,
          speaker: messageSpeaker(message.role, message.speaker),
          content: message.content,
          createdAt: message.createdAt,
        };
      });
      const { conversationId, title, updatedAt, lastRunStatus } = chat;
      return { conversationId, title, updatedAt, lastRunStatus, messages };
    });
  }

  if (!Array.isArray(result?.spaces)) throw invalid;
  const spaces = result.spaces.map(space => {
    if (typeof space?.projectId !== "string" || !UUID.test(space.projectId) ||
        typeof space.name !== "string") throw invalid;
    return { projectId: space.projectId, name: space.name, chats: readChats(space.chats) };
  });

  if (options.json) {
    const localChats = result.localChats === undefined ? undefined : readChats(result.localChats);
    console.log(JSON.stringify({ spaces, localChats }));
    return;
  }
  if (!spaces.length) console.log("No connected spaces available to this session.");
  for (const space of spaces) {
    console.log(shownPath(space.name));
    if (!space.chats.length) console.log("  No recent shared chats available.");
    for (const chat of space.chats) {
      const status = chat.lastRunStatus ? ` (${chat.lastRunStatus})` : "";
      console.log(shownPath(`  ${chat.title || "Untitled chat"}${status} · ${chat.updatedAt}`));
    }
  }
}
