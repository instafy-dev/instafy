import {
  type ResolvedPromptAgentSelection,
  startsWithAssistantMention,
} from "../../../conversations/assistantMentions";
import { isChoiceAnswer, readChoiceAnswerAgentHandle } from "../../../conversations/choiceAnswer";
import { goalCommandStartsTurn, parseGoalCommand, type GoalCommand } from "../../../conversations/conversationGoals";
import type { SubmitConversationRuntimeOverride } from "../../../conversations/useConversation";
import { parseTerminalCommandRequest } from "../../../conversations/terminalCommand";
import type { ChatMessage } from "../types";
import {
  buildNewBrowserSessionMessage,
  shouldAutoTargetBrowserSessionMessage,
  toBrowserSessionPageTarget,
  type BrowserSessionPage,
  type BrowserSessionPageTarget,
} from "./browserSessionPages";
import { resolveChatLocalCapabilityHandle } from "./chatLocalCapabilityIntent";

export type ChatSubmitOverride = {
  message: string;
  editorState: string | null;
  targetAgentHandles?: string[];
  browserPageTarget?: BrowserSessionPageTarget | null;
  browserLaunchMode?: "new_page" | null;
  metadata?: Record<string, unknown> | null;
  runtimeOverride?: SubmitConversationRuntimeOverride | null;
  clientMessageId?: string;
};

type BuildChatSubmitPlanOptions = {
  activeConversationMessages: ChatMessage[];
  /**
   * Whether a message that reads like a browser instruction ("click the banner
   * there") may be aimed at the open browser page. Off in a skill setup, whose
   * replies answer the setup. Defaults to on.
   */
  autoTargetBrowserPage?: boolean;
  browserTargetingEnabled: boolean;
  browserSessionOpen: boolean;
  hasHiddenBrowserSession: boolean;
  imageAttachmentCount: number;
  inputValue: string;
  override?: ChatSubmitOverride;
  pendingBrowserLaunchMode: "new_page" | null;
  preferredBrowserPage: BrowserSessionPage | null;
  resolvePromptAgentTargets: (
    prompt: string,
    options?: {
      useSticky?: boolean;
      updateSticky?: boolean;
      answersAgentHandle?: string | null;
    },
  ) => ResolvedPromptAgentSelection;
};

export type ChatSubmitPlan = {
  agentSelection: ResolvedPromptAgentSelection;
  browserLaunchMode: "new_page" | null;
  browserPageTarget: BrowserSessionPageTarget | null;
  dispatchedMessage: string;
  goalCommand: GoalCommand | null;
  messageRequiresAi: boolean;
  messageRequiresRuntime: boolean;
  messageToSend: string;
  shouldApplyBrowserPageTarget: boolean;
  shouldApplyNewBrowserLaunch: boolean;
  shouldConsumeNewBrowserLaunch: boolean;
  terminalRequest: ReturnType<typeof parseTerminalCommandRequest>;
  trimmed: string;
};

export function buildChatSubmitPlan({
  activeConversationMessages,
  autoTargetBrowserPage = true,
  browserTargetingEnabled,
  browserSessionOpen,
  hasHiddenBrowserSession,
  imageAttachmentCount,
  inputValue,
  override,
  pendingBrowserLaunchMode,
  preferredBrowserPage,
  resolvePromptAgentTargets,
}: BuildChatSubmitPlanOptions): ChatSubmitPlan {
  const trimmed = override ? override.message.trim() : inputValue.trim();
  // What the person wrote, and only that: an empty composer sends nothing.
  const messageToSend = trimmed;
  const browserLaunchMode = browserTargetingEnabled
    ? (override?.browserLaunchMode ?? pendingBrowserLaunchMode)
    : null;
  const autoBrowserPageTarget =
    browserSessionOpen || hasHiddenBrowserSession
      ? preferredBrowserPage
        ? toBrowserSessionPageTarget(preferredBrowserPage)
        : null
      : null;
  const browserPageTarget = browserTargetingEnabled
    ? (override?.browserPageTarget ?? autoBrowserPageTarget)
    : null;
  const canApplyBrowserPageTarget =
    autoTargetBrowserPage &&
    Boolean(browserPageTarget) &&
    !messageToSend.trimStart().startsWith("/") &&
    shouldAutoTargetBrowserSessionMessage(messageToSend);

  const aiOverride = startsWithAssistantMention(messageToSend);
  const resolvedAgentSelection = resolvePromptAgentTargets(messageToSend, {
    useSticky: true,
    updateSticky: true,
    answersAgentHandle: readChoiceAnswerAgentHandle(override?.metadata),
  });
  const overrideTargetAgentHandles = override?.targetAgentHandles
    ?.map((handle) => handle.trim().replace(/^@+/, "").toLowerCase())
    .filter((handle, index, all) => handle.length > 0 && all.indexOf(handle) === index);
  const agentSelection = overrideTargetAgentHandles
    ? { ...resolvedAgentSelection, targetHandles: overrideTargetAgentHandles }
    : resolvedAgentSelection;
  const hasMentionedAgent = agentSelection.explicitMentionedHandles.length > 0;
  const hasAgentTarget = agentSelection.targetHandles.length > 0;
  const terminalRequest = parseTerminalCommandRequest(messageToSend);
  const goalCommand = parseGoalCommand(messageToSend);
  // A press on a question's button only answers the question: whatever its
  // words look like, it starts nothing by itself. A goal is an agent's to work
  // on, also when it says "take a photo".
  const localBuiltInCapabilityHandle = goalCommand || isChoiceAnswer(override?.metadata)
    ? null
    : resolveChatLocalCapabilityHandle({
        activeConversationMessages,
        carriesAttachments: imageAttachmentCount > 0,
        targetHandles: agentSelection.targetHandles,
        prompt: messageToSend,
      });
  // Pausing or clearing a goal only changes what is saved: no agent runs.
  const startsNoTurn = Boolean(localBuiltInCapabilityHandle) ||
    (goalCommand !== null && !goalCommandStartsTurn(goalCommand));
  const messageRequiresAi = !startsNoTurn && (hasAgentTarget || aiOverride || hasMentionedAgent);
  const messageRequiresRuntime = messageRequiresAi || Boolean(terminalRequest);
  const shouldApplyBrowserPageTarget =
    canApplyBrowserPageTarget && messageRequiresAi && browserLaunchMode !== "new_page";
  const shouldApplyNewBrowserLaunch =
    browserLaunchMode === "new_page" &&
    messageRequiresAi &&
    !messageToSend.trimStart().startsWith("/");
  // A message aimed at a browser page goes out in the person's own words: the
  // page reaches a browser turn as its bound tab (`browserPageId`), never as a
  // sentence that names it, which would make the turn about that page.
  const dispatchedMessage = shouldApplyNewBrowserLaunch
    ? buildNewBrowserSessionMessage(messageToSend)
    : messageToSend;
  const shouldConsumeNewBrowserLaunch = !override?.browserLaunchMode && shouldApplyNewBrowserLaunch;

  return {
    agentSelection,
    browserLaunchMode,
    browserPageTarget,
    dispatchedMessage,
    goalCommand,
    messageRequiresAi,
    messageRequiresRuntime,
    messageToSend,
    shouldApplyBrowserPageTarget,
    shouldApplyNewBrowserLaunch,
    shouldConsumeNewBrowserLaunch,
    terminalRequest,
    trimmed,
  };
}
