import { useNativeBackButtonAction } from "../native/useNativeBackButtonAction";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useBlocker } from "react-router-dom";
import { Button } from "../components/Button";
import { StudioDialogModal } from "../components/aria/StudioModal";
import { isFileBufferDraftKey, useStudioDraftSnapshot, useStudioDraftStore } from "../workspace/StudioDrafts";
import { isDesktopShell } from "../lib/desktopShell";
import { usePendingChatAttachments } from "../screens/studio/components/ChatAttachmentDrafts";
import type { AccountChangeGuard } from "./accountNavigation";

const runImmediately = (action: () => void) => action();
const NavigationContext = createContext(runImmediately);
export function useStudioGuardedNavigation() { return useContext(NavigationContext); }
const AccountChangeContext = createContext<AccountChangeGuard>(action => action());
export function useStudioGuardedAccountChange() { return useContext(AccountChangeContext); }

/** Guard Router Back/Forward and the tab owner's imperative entry points alike. */
export function StudioDraftNavigationGuard({ children, canChangeAccount }: {
  children: ReactNode;
  canChangeAccount?: () => boolean;
}) {
  const store = useStudioDraftStore();
  const { drafts, protections } = useStudioDraftSnapshot();
  const { state: attachments, getCurrent: currentAttachments } = usePendingChatAttachments();
  const [pending, setPending] = useState<{
    action: () => void | boolean;
    accountChange?: boolean;
    verify?: () => Promise<boolean>;
  } | null>(null);
  const [check, setCheck] = useState<"idle" | "checking" | "unavailable">("idle");
  const checking = useRef<symbol | null>(null);
  const confirmedReload = useRef(false);
  const resetCheck = useCallback(() => {
    checking.current = null;
    setCheck("idle");
  }, []);
  useEffect(() => () => { checking.current = null; }, []);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    const snapshot = store?.getSnapshot();
    if (snapshot?.drafts.length && nextLocation.pathname !== "/studio") return true;
    if (!snapshot?.protections.length) return false;
    if (currentLocation.pathname !== nextLocation.pathname) return true;
    const current = new URLSearchParams(currentLocation.search);
    const next = new URLSearchParams(nextLocation.search);
    // Canonical controller IDs and drawer changes do not leave the editor.
    // Blocking those background URL updates would prompt without a user navigation.
    return ["projectId", "panel", "settingsTab", "settingsCategory", "settingsItem",
      "settingsOrgId", "teamId", "conversationId", "jobId", "reviewTab"]
      .some(key => current.get(key) !== next.get(key));
  });
  const run = useCallback((action: () => void) => {
    resetCheck();
    if (store?.getSnapshot().protections.length) setPending({ action });
    else action();
  }, [store, resetCheck]);
  const guardAccountChange = useCallback<AccountChangeGuard>((action, verify) => {
    if (!canChangeAccount?.()) return false;
    resetCheck();
    const snapshot = store?.getSnapshot();
    if (snapshot?.protections.length || snapshot?.drafts.length || currentAttachments()) {
      setPending({ action, verify, accountChange: true });
    } else return action();
  }, [store, currentAttachments, canChangeAccount, resetCheck]);
  const hasWork = drafts.length > 0 || protections.length > 0;
  const pendingAttachments = pending?.accountChange && attachments;
  // Unsaved Files buffers stay on this device, so leaving does not discard them.
  const fileDraftCount = drafts.filter(item => isFileBufferDraftKey(item.key)).length;
  const onlyFileBuffers = !protections.length && fileDraftCount > 0 && fileDraftCount === drafts.length;
  // In the Desktop app a blocked unload silently cancels closing the window or
  // quitting (no dialog is shown there), so kept file buffers never block it.
  const blocksUnload = hasWork && !(onlyFileBuffers && isDesktopShell());
  // An unattended restart must also preserve in-memory files and quoted
  // replies, even when the person could choose to close the window manually.
  const blocksRestart = blocksUnload || Boolean(attachments);
  useLayoutEffect(() => {
    const report = window.instafyDesktop?.desktopUpdaterSetRestartBlocked;
    if (!report) return;
    void report(blocksRestart).catch(() => undefined);
    return () => { void report(true).catch(() => undefined); };
  }, [blocksRestart]);
  useEffect(() => {
    if (!blocksUnload) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (confirmedReload.current) return;
      // Discard can immediately reload the document, before effect cleanup.
      const current = store?.getSnapshot();
      if (current && !current.drafts.length && !current.protections.length) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [blocksUnload, store]);
  const stay = () => {
    resetCheck();
    setPending(null);
    if (blocker.state === "blocked") blocker.reset();
  };
  const leave = async () => {
    if (busy || checking.current || check !== "idle") return;
    if (pending?.accountChange) {
      if (!canChangeAccount?.() || blocker.state === "blocked") return stay();
      if (pending.verify) {
        const request = Symbol();
        const snapshot = store?.getSnapshot();
        checking.current = request;
        setCheck("checking");
        const valid = await pending.verify().catch(() => false);
        if (checking.current !== request) return;
        resetCheck();
        if (!valid || !canChangeAccount?.()) return setCheck("unavailable");
        if (store?.getSnapshot() !== snapshot || currentAttachments() === "sending") return;
      }
      // Start the confirmed reload before discarding anything. A stale
      // login or a rejected storage write leaves editors and drafts intact.
      confirmedReload.current = true;
      try {
        if (pending.action() === false) return setCheck("unavailable");
      } catch {
        return setCheck("unavailable");
      } finally {
        confirmedReload.current = false;
      }
    }
    protections.forEach(item => {
      item.discard?.();
      // Release synchronously: the continuation can navigate before React runs
      // the editor effect cleanup, which would otherwise block the same click twice.
      store?.unprotect(item.id);
    });
    if (blocker.state === "blocked") {
      if (blocker.location.pathname !== "/studio") store?.clearDrafts();
      blocker.proceed();
    } else {
      if (pending?.accountChange) store?.clearDrafts();
      else pending?.action();
    }
    setPending(null);
  };
  const busy = protections.some(item => !item.discard) || pendingAttachments === "sending";
  useNativeBackButtonAction(Boolean(pending) || blocker.state === "blocked", stay, 300);
  return <NavigationContext.Provider value={run}>
    <AccountChangeContext.Provider value={guardAccountChange}>{children}</AccountChangeContext.Provider>
    <StudioDialogModal isOpen={Boolean(pending) || blocker.state === "blocked"} onOpenChange={open => { if (!open) stay(); }}
      isDismissable dialogAriaLabel="Unfinished work" modalClassName="p-5">
      <h2 className="text-lg font-semibold">{busy ? "Work is still in progress" : "Leave unfinished work?"}</h2>
      <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
        {check === "checking" ? "Checking access before switching accounts…"
          : check === "unavailable" ? "Couldn’t switch accounts. Your unfinished work is still here."
          : busy ? "Wait for the current operation to finish before leaving."
          : pendingAttachments ? "Switching accounts will discard unsent attachments, quoted replies and any unsaved settings."
          : protections.length ? `Your ${protections[0].label} is still open. Discard it to leave, or keep editing.`
            : onlyFileBuffers
              ? `You have unsaved edits in ${fileDraftCount} ${fileDraftCount === 1 ? "file" : "files"}. They stay on this device until you save.`
              : "Your unsaved settings are kept while you browse Studio. Leaving Studio will discard them."}
      </p>
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <Button onPress={stay} variant="outline" autoFocus>Keep editing</Button>
        {!busy && check === "idle" ? <Button onPress={leave}>{pendingAttachments ? "Discard and leave" : onlyFileBuffers ? "Leave" : hasWork ? "Discard and leave" : "Continue"}</Button> : null}
      </div>
    </StudioDialogModal>
  </NavigationContext.Provider>;
}
