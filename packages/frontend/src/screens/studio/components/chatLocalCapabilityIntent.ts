import { resolveSingleLocalCapabilityHandleForPrompt } from "../../../capabilities/localCapabilityRuntime";
import { parseTerminalCommandRequest } from "../../../conversations/terminalCommand";
import type { ChatMessage } from "../types";

export function resolveChatLocalCapabilityHandle({
  activeConversationMessages,
  carriesAttachments,
  prompt,
  targetHandles,
}: {
  activeConversationMessages: ChatMessage[];
  carriesAttachments: boolean;
  prompt: string;
  targetHandles: Iterable<string>;
}) {
  if (parseTerminalCommandRequest(prompt)) {
    return null;
  }

  return resolveSingleLocalCapabilityHandleForPrompt({
    targetHandles,
    prompt,
    carriesAttachments,
    conversationMessages: activeConversationMessages,
  });
}
