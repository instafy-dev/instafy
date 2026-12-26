import { useCallback, useEffect, useRef, useState } from "react";
import type { SubmitConversationOptions } from "../../../conversations/conversationSubmitTypes";
import {
  buildSkillImportMessage,
  buildSkillUpdateMessage,
  deriveSkillSourceLabel,
} from "../../../conversations/skillCommands";
import type { StatusToastOptions } from "../../../status/StatusProvider";
import { useStudioEditorDismissal } from "../../../navigation/useStudioEditorDismissal";

type ImportTaskParams = {
  source: string;
  request?: { text: string; recipient: string; assertCurrent: () => void };
  skillName?: string | null;
  overwrite?: boolean;
  /**
   * For Connect's Update, which replaces the files and runs no setup. Looks at
   * them once more right before sending; false stops it.
   */
  update?: () => Promise<boolean>;
  /** Optional toast label ("Connecting <label>."); the tiles pass the product name. */
  label?: string;
};

type UseSkillsImportFlowParams = {
  /** Read at send time through a ref so a stale closure cannot send into a previous conversation. */
  activeConversationId: string | null;
  assistantEnabled: boolean;
  onSubmit: (
    conversationId: string | null,
    text: string,
    options?: SubmitConversationOptions,
  ) => Promise<unknown>;
  showStatus: (
    message: string,
    intent?: "info" | "success" | "warning" | "error",
    durationMs?: number,
    options?: StatusToastOptions,
  ) => void;
  loadSkills?: () => Promise<void>;
  /** Only ever invoked by the toast's "Open chat" action, never by the flow itself. */
  onOpenChat?: () => void;
};

// Connect and custom imports send one command. Only an explicit draft
// confirmation carries the original message in that same turn.
// `/skills import <source>[ --name <name>][ --overwrite] --start`, or
// `/skills update <source> --name <name>` for Connect's Update, with
// `expectedLaneIdle: true`. The hook never creates a conversation, opens a
// tab, switches panels or pushes a URL.
export function useSkillsImportFlow(options: UseSkillsImportFlowParams) {
  const { showStatus } = options;
  const [importSource, setImportSource] = useState("");
  const [importName, setImportName] = useState("");
  const [importOverwrite, setImportOverwrite] = useState(false);
  const [importPending, setImportPending] = useState(false);
  const [addSkillModalOpen, setAddSkillModalOpen] = useState(false);
  const resetImport = useCallback(() => {
    setAddSkillModalOpen(false);
    setImportSource("");
    setImportName("");
    setImportOverwrite(false);
  }, []);
  const dismissImport = useStudioEditorDismissal({
    isOpen: addSkillModalOpen,
    isDirty: Boolean(importSource || importName || importOverwrite),
    isPending: importPending,
    label: "skill import",
    onDiscard: resetImport,
  });
  const changeAddSkillModalOpen = useCallback((open: boolean) => {
    if (open) setAddSkillModalOpen(true);
    else dismissImport();
  }, [dismissImport]);

  const refreshTimeoutRef = useRef<number[]>([]);
  // Read the chat, permission and submit handler from a single committed render.
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  }, [options]);

  const clearRefreshTimeouts = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    for (const timeoutId of refreshTimeoutRef.current) {
      window.clearTimeout(timeoutId);
    }
    refreshTimeoutRef.current = [];
  }, []);

  useEffect(() => clearRefreshTimeouts, [clearRefreshTimeouts]);

  const queueSkillImportTask = useCallback(
    async (params: ImportTaskParams) => {
      const source = params.source.trim();
      if (!source) {
        return false;
      }
      const { activeConversationId, assistantEnabled, onSubmit } = latest.current;
      if (!assistantEnabled) {
        showStatus("Turn on AI for this chat, then add skills.", "warning", 4000);
        return false;
      }

      setImportPending(true);
      try {
        if (params.update) {
          if (!(await params.update())) return false;
          // The file check can outlive either the chat or the permission to send.
          if (latest.current.activeConversationId !== activeConversationId || !latest.current.assistantEnabled) return false;
        }
        const text = params.update
          ? buildSkillUpdateMessage(source, params.skillName ?? "")
          : buildSkillImportMessage({
              source,
              skillName: params.skillName,
              overwrite: params.overwrite,
              start: true,
            });
        const request = params.request;
        await onSubmit(activeConversationId, request?.text ?? text, {
          ...(request && {
            dispatchInput: text + " --request\n" + request.text,
            targetAgentHandles: [request.recipient],
            assertDispatchCurrent: request.assertCurrent,
            // The consent sheet owns this draft until the controller accepts
            // it. The dispatch receipt below reports any refusal once.
            onWaitingMessageNotSent: () => undefined,
            callerReportsDispatchErrors: true,
          }),
          expectedLaneIdle: true,
          requireDispatch: true,
        });
        clearRefreshTimeouts();
        // The user can change spaces while an import waits in the send queue.
        // Never let an old timer overwrite the new space's listing.
        if (latest.current.loadSkills && typeof window !== "undefined") {
          refreshTimeoutRef.current = [2000, 7000].map(delay =>
            window.setTimeout(() => void latest.current.loadSkills?.(), delay),
          );
        }
        const openChat = latest.current.onOpenChat;
        showStatus(
          params.label
            ? `${params.update ? "Updating" : "Connecting"} ${params.label}.`
            : `Adding skills from ${deriveSkillSourceLabel(source)}.`,
          "info",
          3500,
          openChat ? { actionLabel: "Open chat", onAction: openChat } : undefined,
        );
        return true;
      } catch (queueError) {
        const message = queueError instanceof Error ? queueError.message : "Unable to add skills.";
        showStatus(message, "error", 4500);
        return false;
      } finally {
        setImportPending(false);
      }
    },
    [clearRefreshTimeouts, showStatus],
  );

  const onSubmitImport = useCallback(async () => {
    const source = importSource.trim();
    if (!source) {
      showStatus("Enter a skill source URL or path.", "warning", 3000);
      return;
    }
    const queued = await queueSkillImportTask({ source, skillName: importName, overwrite: importOverwrite });
    if (queued) resetImport();
  }, [importName, importOverwrite, importSource, queueSkillImportTask, resetImport, showStatus]);

  const handleOpenAddSkillModal = useCallback((prefill?: { source?: string; name?: string }) => {
    if (prefill?.source != null) {
      setImportSource(prefill.source);
    }
    if (prefill?.name != null) {
      setImportName(prefill.name);
    }
    setAddSkillModalOpen(true);
  }, []);

  return {
    modalProps: {
      isOpen: addSkillModalOpen,
      onOpenChange: changeAddSkillModalOpen,
      importPending,
      importSource,
      onImportSourceChange: setImportSource,
      importName,
      onImportNameChange: setImportName,
      importOverwrite,
      onImportOverwriteChange: setImportOverwrite,
      onSubmitImport,
    },
    queueSkillImportTask,
    handleOpenAddSkillModal,
  };
}
