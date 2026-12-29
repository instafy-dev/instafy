import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * How ChatPanel decides whom a message goes to that names nobody, and what a
 * typed reply starts with. Mounting ChatPanel in jsdom is not practical, so
 * this reads its source; talkingTo.test.ts and messageSelectionReply.test.ts
 * cover what each piece answers.
 */
const chatPanel = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ChatPanel.tsx"),
  "utf8",
);

describe("whom a message goes to in ChatPanel", () => {
  it("asks the chat itself while the person said nothing about it on this page", () => {
    // In a chat of their own only: teammates' chats took every message that
    // named nobody to the agent someone once named there.
    expect(chatPanel).toMatch(
      /const talkedTo = useMemo\(\s*\(\) => activeConversationEntry && conversationHumanPeerContext\.resolved && !conversationHumanPeerContext\.hasHumanPeer\s*\? agentTalkedTo\(\{ \.\.\.activeConversationEntry, messages: recentMessages \}, runs, currentUserId\)\s*: null,/,
    );
    expect(chatPanel).toContain("(stickyMentionedAgentByConversationRef.current.get(conversationKey) ?? talkedTo)");
    // The box asks for an AI or a computer for the same agent.
    expect(chatPanel).toContain(
      'const stickyRecipient = stickyMentionedAgentByConversationRef.current.get(activeConversationId ?? "") ?? talkedTo;',
    );
    // "Chat without AI" is the person's word for nobody, so the chat isn't asked again.
    expect(chatPanel).toContain('stickyMentionedAgentByConversationRef.current.set(activeConversationId, "");');
  });

  it("takes the usual recipient from the loaded transcript when a chat is reopened", () => {
    expect(chatPanel).toContain("usualChatAgent(recentMessages, currentUserId, agentHandles)");
    expect(chatPanel).toContain("chooseManualRecipient(text, composerAgents,");
    expect(chatPanel).toContain("const continuousTargets = composerAgents.map(");
  });

  it("puts the name of the agent a reply quotes after the quote", () => {
    expect(chatPanel).toMatch(/prependQuote\(nextValue \+ replyAddress\(\{\s*quoted,/);
  });
});
