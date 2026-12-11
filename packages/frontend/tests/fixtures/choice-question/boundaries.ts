import { RUN_STOP_FIXTURE_STUBS } from "../run-stop-control/dataStubs";

/** Inert data boundaries only: the message rows, the card, the composer and their styles are production code. */
export const choiceQuestionBoundaries: Record<string, string> = {
  ...RUN_STOP_FIXTURE_STUBS,
  "/src/conversations/ConversationsProvider.tsx": `
    export const useConversations = () => ({ activeConversation: null, conversations: [] });
  `,
  "/src/runtime/useRuntime.tsx": `
    export const useRuntime = () => ({ runs: {}, effectiveRuntimeId: null, runtimeReady: false });
  `,
};
