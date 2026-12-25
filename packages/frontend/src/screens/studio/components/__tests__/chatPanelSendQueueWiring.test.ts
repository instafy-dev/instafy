import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

/**
 * Which queue ChatPanel keeps a chat's waiting messages in. Mounting ChatPanel
 * in jsdom is not practical, so this reads its source;
 * useChatLocalSendQueue.test.tsx covers what the queue then does.
 */
const chatPanel = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ChatPanel.tsx"),
  "utf8",
);

it("keeps a chat's waiting messages by its id on the server, which a restart doesn't change", () => {
  expect(chatPanel).toContain(
    "chatSendQueueKeys(activeProjectId, activeConversationId, activeConversationControllerId, currentUserId)",
  );
});

it("checks what waits against the chat's history, the only place a stored message is in after a reload", () => {
  expect(chatPanel).toContain("messages: recentMessages,");
  expect(chatPanel).toContain("useChatLocalSendQueue(localQueueKeys, recentMessages)");
});
