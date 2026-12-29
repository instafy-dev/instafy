import type { ControllerRuntimeStatusEntry } from "../services/runtimeController/runtimes";
import type { ChatMessage } from "../screens/studio/types";
import type { ConversationState, CreateConversationOptions, RecoveredDraft } from "./conversationState";
import type { ConversationGoal } from "./conversationGoals";

export interface SubmitConversationRuntimeOverride {
  runtimeId: string | null;
  runtimeDisplayName: string | null;
  preferRuntime: boolean | null;
}

/**
 * Why a message that waits on this device was not sent:
 * - "allowance": the day's Instafy AI prompts are used up.
 * - `reason`: something else that only the person can change, in words for them.
 * - "not-sent": it can go out later. It never left, or no answer came, so the
 *   controller may have it.
 */
export type WaitingMessageNotSent = "allowance" | "not-sent" | { reason: string };

export interface SubmitConversationOptions {
  imageFile?: File | null;
  imageFiles?: File[];
  /**
   * Plain text or Markdown files sent with the message as `kind: "file"`
   * attachments. They are stored like images, in the conversation's Storage
   * folder, before the message is sent.
   */
  textFiles?: File[];
  /**
   * Called once every attachment is stored, as the message is shown and
   * before it is sent, so the composer can take them out of its tray.
   */
  onAttachmentsStored?: () => void;
  /** Opt the composer into draft recovery and report unconfirmed delivery. */
  onDispatchFailed?: () => void;
  /**
   * For a message that waits on this device: it was not sent and goes on
   * waiting. Its queue shows it until it is out, so until then the chat shows
   * neither the message nor an error.
   */
  onWaitingMessageNotSent?: (why: WaitingMessageNotSent) => void;
  /**
   * The caller shows a failed attachment upload itself (the merge notice), so
   * the flow only throws the ChatAttachmentUploadError.
   */
  callerReportsAttachmentErrors?: boolean;
  editorState?: string | null;
  agentHandles?: string[];
  /** Whom the send is for, where that was settled before it (resolvePromptAgentSelection). */
  targetAgentHandles?: readonly string[];
  /** The agent the chat's goal is with, whom a plain `/goal resume` goes on with (latestGoalAgentHandle). */
  goalAgentHandle?: string | null;
  dispatchInput?: string | null;
  metadata?: Record<string, unknown> | null;
  runtimeOverride?: SubmitConversationRuntimeOverride | null;
  /** Only this send can share its preflight start. Never persisted in the queue or message. */
  runtimeRecovery?: { projectId: string; userId: string; requested: Promise<string | null> };
  expectedLaneIdle?: boolean;
  /**
   * The message's own id, for one that may be sent more than once. The
   * controller stores a message once per id. Defaults to a new one.
   */
  clientMessageId?: string;
  /**
   * Opt-in UI transactions must reject unless the controller started a run
   * for the prompt or put it in the conversation's send queue.
   */
  requireDispatch?: boolean;
  /** Identifies the single accepted turn for a follow-up that is already being typed. */
  onRunAccepted?: (runId: string, jobId: string | null) => void;
  /**
   * The caller says in its own words what became of a send the controller
   * refused (a hand-back), so the refusal adds no error row to the chat.
   * Only with `requireDispatch`, which rejects with the refusal.
   */
  callerReportsDispatchErrors?: boolean;
  /** Local-only scope fence, rechecked after preflight immediately before send. */
  assertDispatchCurrent?: () => void;
}

export interface UseConversationSubmitFlowArgs {
  conversations: ConversationState[];
  activeConversation: ConversationState | null;
  activeProjectId: string | null;
  currentUserId: string | null;
  preferredRuntimeId: string | null;
  runtimeStatuses: ControllerRuntimeStatusEntry[];
  effectiveRuntimeId: string | null;
  effectiveRuntimeSource: "session" | "preference" | "auto";
  showStatus: (
    message: string,
    intent: "info" | "success" | "warning" | "error",
    durationMs?: number,
  ) => void;
  createConversation: (options?: CreateConversationOptions) => ConversationState;
  selectConversation: (conversationId: string) => void;
  markConversationRead: (conversationId: string) => void;
  setConversationDraft: (
    conversationId: string,
    draft: string,
    editorState?: string | null,
  ) => void;
  setConversationControllerId: (conversationId: string, controllerId: string | null) => void;
  setConversationTitle: (conversationId: string, title: string) => void;
  setConversationGoal: (conversationId: string, goal: ConversationGoal | null, expectedGoal?: ConversationGoal | null) => void;
  appendMessages: (conversationId: string, messages: ChatMessage[]) => void;
  /** Drop a local optimistic message and optionally recover its draft. */
  removeUnsentMessage: (conversationId: string, clientMessageId: string, recover?: RecoveredDraft) => void;
  updateMessage: (
    conversationId: string,
    messageId: string,
    updater: (message: ChatMessage) => ChatMessage,
  ) => void;
  linkRunToConversation: (runId: string, conversationId: string) => void;
  /** Marks a send on its way to the controller, so the typing row shows from the press of Send. */
  beginConversationDispatch?: (conversationId: string, token: string) => void;
  /** Ends that mark once the controller answered or the send failed. */
  endConversationDispatch?: (conversationId: string, token: string) => void;
}
