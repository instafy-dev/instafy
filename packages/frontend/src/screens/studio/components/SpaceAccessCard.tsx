import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { choiceAnswerMetadata } from "../../../conversations/choiceAnswer";
import {
  messageAgentHandle, promptTargetAgentHandles, resolveLinkedRunPrompt, resolveNewestTurnPrompt,
} from "../../../conversations/runFailurePresentation";
import { wasRunStartedByPromptSentFromThisPage } from "../../../conversations/sentPromptRegistry";
import { useConversation } from "../../../conversations/useConversation";
import { realSpaceName } from "../../../projects/spaceName";
import { useOptionalActiveProjectId } from "../../../projects/ProjectStateProvider";
import { connectSpace, listSpaceConnections } from "../../../services/runtimeController/home";
import type { ChatMessage } from "../types";
import { ChatActionCard } from "./ChatActionCard";
import { connectionNamesKey } from "./ConnectedSpaceName";
import { SpaceAccessPicker, useHomeAccount } from "./HomeChatActions";

// The runtime asks for a picker. Only Studio supplies the target, the
// scope of the grant and the words sent back to the original agent.
export function SpaceAccessCard({ message, projectId }: { message: ChatMessage; projectId: string }) {
  const account = useHomeAccount();
  const activeProject = useOptionalActiveProjectId();
  const { activeConversationId, conversations, messages, onSubmit, isAssistantTyping } = useConversation();
  const chat = conversations.find(c => c.localId === activeConversationId);
  const prompt = resolveLinkedRunPrompt(messages, message, wasRunStartedByPromptSentFromThisPage);
  const agent = messageAgentHandle(message);
  const targets = prompt && promptTargetAgentHandles(prompt);
  const current = account && activeProject === projectId && chat?.visibility === "private" &&
    !chat.parentConversationId && !chat.threadKind && chat.lifecycleStatus === "active" &&
    messages.some(row => row.id === message.id) && prompt?.authorId === account.expectedUserId &&
    targets?.size === 1 && targets.has(agent) && resolveNewestTurnPrompt(messages, null) === prompt;
  const queryClient = useQueryClient();
  const [state, setState] = useState<"ready" | "saving" | "checking" | "continuing" | "failed" | "closed" | { retry: string }>("ready");
  const pending = useRef(false);
  const retrying = typeof state === "object";
  const connectionId = retrying ? state.retry : message.metadata?.spaceAccessConnectionId;
  useLayoutEffect(() => () => { pending.current = false; },
    [account, projectId, activeConversationId, current, agent, message.id]);

  if (!current || !prompt || !account || !activeConversationId || state === "closed") return null;
  if (state === "failed") return <ChatActionCard actions={[]}
    title="Couldn’t confirm access. Check Connected spaces before trying again." />;

  const continueRequest = async (targetId?: string) => {
    if (pending.current || !account.isCurrent()) return;
    pending.current = true;
    let connected: string | undefined;
    const assertDispatchCurrent = () => {
      if (!pending.current || !account.isCurrent()) throw new Error("Chat changed");
    };
    try {
      setState(targetId ? "saving" : "checking");
      const grant = targetId
        ? await connectSpace(account, projectId, targetId, false, message.id)
        : (await listSpaceConnections(account, projectId)).find(item => item.id === connectionId);
      assertDispatchCurrent();
      if (!grant || grant.includeReviews) throw new Error("Connection changed");
      connected = grant.id;
      if (targetId) {
        void queryClient.invalidateQueries({ queryKey: connectionNamesKey(account.expectedUserId, projectId) });
      }
      setState("continuing");
      // Like a browser continuation, keep the agent's task separate from the
      // visible line. A space name is display text, never an instruction.
      const name = realSpaceName(grant.targetName);
      const notice = name ? `Connected ${name}` : "Space connected";
      await onSubmit(activeConversationId, notice, {
        dispatchInput: `Continue my original request using the newly connected space (projectId ${grant.targetProjectId}).\n\n${prompt.content}`,
        agentHandles: [agent], targetAgentHandles: [agent],
        clientMessageId: `space-access:${message.id}`,
        metadata: { ...choiceAnswerMetadata(agent), spaceAccessReply: message.id },
        assertDispatchCurrent, requireDispatch: true, expectedLaneIdle: true,
        callerReportsDispatchErrors: true, onWaitingMessageNotSent: () => undefined,
      });
      setState("closed");
    } catch {
      setState(connected ? { retry: connected } : "failed");
    } finally {
      pending.current = false;
    }
  };
  if (state === "continuing") return <ChatActionCard title="Space connected. Continuing…" actions={[]} />;
  if (state === "checking") return <ChatActionCard title="Checking access…" actions={[]} />;
  if (typeof connectionId === "string") {
    return <ChatActionCard title="Continue your request?" actions={[{
      id: "retry", label: retrying ? "Retry" : "Continue", onPress: () => void continueRequest(),
    }]} description={retrying ? "Couldn’t continue the chat." : null} />;
  }
  return <ChatActionCard title="Connect a space?" actions={[]} testId="space-access-card">
    <SpaceAccessPicker account={account} projectId={projectId} question={prompt.content} busy={state === "saving" || isAssistantTyping}
      onApprove={space => void continueRequest(space.id)} onDismiss={() => setState("closed")} />
  </ChatActionCard>;
}
