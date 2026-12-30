// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildConnectorImportMessage, SKILL_CONNECTORS } from "../connectors";
import { resolveChatComposerAffordances } from "../chatComposerAffordances";
import type { QueuedChatSendItem } from "../chatSendQueueStorage";
import { useChatSendQueuePresentation } from "../useChatSendQueuePresentation";

type PresentationInput = Parameters<typeof useChatSendQueuePresentation>[0];
type MachineState = Pick<
  PresentationInput,
  "hostedRuntimeEnsuring" | "runtimeEnsureError" | "runtimeReady" | "waitingForPreferredRuntime"
>;

const QUEUED: QueuedChatSendItem = {
  id: "queued-1",
  message: "Add a due date to each todo",
  editorState: null,
  createdAt: 1,
  targetAgentHandles: ["octo"],
  browserPageTarget: null,
  browserLaunchMode: null,
};

const NOT_READY: MachineState = {
  hostedRuntimeEnsuring: false,
  runtimeEnsureError: null,
  runtimeReady: false,
  waitingForPreferredRuntime: false,
};

let presentation: ReturnType<typeof useChatSendQueuePresentation> | null = null;

function Probe({ machine, item = QUEUED, items, recentMessages }: {
  machine: MachineState;
  item?: QueuedChatSendItem;
  items?: QueuedChatSendItem[];
  recentMessages?: PresentationInput["recentMessages"];
}) {
  presentation = useChatSendQueuePresentation({
    activeConversationControllerId: "controller-1",
    activeConversationRun: null,
    chatSendQueue: items ?? [item],
    recentMessages,
    heldMessageRetry: () => ({ waitReason: null }),
    aiMissing: false,
    currentRuntime: null,
    isAssistantTyping: false,
    outOfCredits: false,
    resolvePromptAgentTargets: () => ({ targetHandles: [] }),
    runtimeControllerEnabled: true,
    sendingAttachment: false,
    ...machine,
  });
  return null;
}

// The composer compares the queue's status label by its words, so a label
// changed in one of the two files but not the other would hold the queue.
describe("a queued message while the space's machine isn't ready", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    presentation = null;
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("shows each pending send once and replaces it by delivery ID even if the queue refresh lags", async () => {
    const server = { ...QUEUED, id: "server-1", source: "server", clientMessageId: "local-1" };
    const manual = { ...QUEUED, id: "server-2", source: "server" };
    const copy = { ...QUEUED, id: "local-1" };
    const items = [server, manual, copy, QUEUED];
    const visible = () => presentation?.queuePreviewItems.map(item => item.id);
    await act(async () => root.render(<Probe machine={NOT_READY} items={items} />));
    expect(visible()).toEqual(["server-1", "server-2", "queued-1"]);
    await act(async () => root.render(<Probe machine={NOT_READY} items={items} recentMessages={[
      { role: "user", metadata: { clientMessageId: "local-1" } },
      { role: "user", metadata: { client_message_id: "send-queue:server-2" } },
      { role: "assistant", metadata: { clientMessageId: "queued-1" } },
    ]} />));
    expect(visible()).toEqual(["queued-1"]);
    expect(presentation?.chatSendQueueDisplay).toHaveLength(4);
  });

  it("shows a queued request without exposing or editing the confirmed setup command", async () => {
    const text = "Open my room scan";
    const tool = SKILL_CONNECTORS.find(c => c.skillName === "instafy-spatial")!;
    const message = buildConnectorImportMessage(tool) + " --request\n" + text;
    const item = { ...QUEUED, message, metadata: { displayContent: text, dispatchContent: message } };
    await act(async () => root.render(<Probe machine={NOT_READY} item={item} />));
    expect(presentation?.chatSendQueueDisplay[0]).toMatchObject({ message: text, editable: false });
    expect(presentation?.queuePreviewItems[0].message).toBe(text);
    expect(item.message).toBe(message);
    const changed = { ...item, message: "Other message" };
    await act(async () => root.render(<Probe machine={NOT_READY} item={changed} />));
    expect(presentation?.chatSendQueueDisplay[0].message).toBe(changed.message);
  });

  it.each<[string, MachineState, string]>([
    ["the selected machine isn't ready", { ...NOT_READY, waitingForPreferredRuntime: true }, "Waiting for a machine"],
    ["a hosted machine is starting", { ...NOT_READY, hostedRuntimeEnsuring: true }, "Waiting for a machine"],
    ["a hosted machine didn't start", { ...NOT_READY, runtimeEnsureError: "No capacity" }, "Machine didn't start"],
    ["no machine is ready", NOT_READY, "Machine not ready"],
  ])("can still be sent through the controller when %s", async (_state, machine, label) => {
    await act(async () => {
      root.render(<Probe machine={machine} />);
    });

    expect(presentation?.queueStatusLabel).toBe(label);
    const { queueCanSendNow } = resolveChatComposerAffordances({
      composerGhostSuggestionRemainder: null,
      credentialsReady: true,
      activeConversationControllerId: "controller-1",
      imageAttachmentCount: 0,
      deferAiGatesForAmbientParticipation: false,
      inputRequiresAi: false,
      inputValue: "",
      onboardingInputLocked: false,
      outOfCredits: false,
      runtimeControllerEnabled: true,
      queueStatusLabel: presentation?.queueStatusLabel ?? null,
      sendingAttachment: false,
      sharedBrowserSendBlocked: false,
      submissionPending: false,
      totalQueuedCount: presentation?.totalQueuedCount ?? 0,
      voiceHoldActive: false,
      voiceInputListening: false,
      voiceInputStarting: false,
      voiceInputTranscribing: false,
    });
    expect(queueCanSendNow).toBe(true);
  });
});
