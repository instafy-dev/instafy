import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  controllerBaseUrl,
  controllerClient,
  runtimeControllerEnabled,
} from "../../../sdk/instafy";
import {
  type CredentialsConnectApiKeyProvider,
  type CredentialsConnectModalProps,
  type CredentialsConnectModalStep,
} from "./CredentialsConnectModal";
import {
  canUseDesktopCodexAuthJson,
  connectDesktopCodexAuthJson,
  useDesktopCodexAuthJsonStatus,
} from "./desktopCodexAuthJson";
import {
  canUseDevServerCodexAuthJson,
  connectDevServerCodexAuthJson,
} from "./devServerCodexAuthJson";
import {
  CHATGPT_CONNECTION_DEFAULT_WARNING,
  CHATGPT_CONNECTION_RESOLUTION_WARNING,
  CHATGPT_CONNECTION_VERIFICATION_WARNING,
  CHATGPT_SIGN_IN_ADDED_BESIDE,
  CHATGPT_SIGN_IN_OF_ANOTHER_ACCOUNT,
  CHATGPT_SIGNED_IN_AGAIN,
} from "./device-auth/deviceAuthCompletion";
import { useDeviceAuthFlow } from "./device-auth/useDeviceAuthFlow";
import { checkCredentialLabel, savableCredentialLabel } from "../../../utils/credentialLabelRules";
import { describeFailedCredentialTest, isLimitedCredentialTest, isRefusedCredentialTest } from "./proxyError";

const {
  createCodex: createCodexCredential,
  revoke: revokeMyCredential,
  setDefault: setDefaultCredential,
  test: testMyCredential,
} = controllerClient.credentials;
const { remove: deleteMyAgent } = controllerClient.agents;

/** A connection that a new one replaces. */
export type CredentialReplaceTarget = {
  id: string;
  /** How messages name it. */
  label: string;
  /**
   * The name it was saved with, or null when it has none. An API key that
   * replaces it, given no name of its own, takes this one.
   */
  savedLabel?: string | null;
};

/**
 * The replaced connection's own name, when it has one the controller would
 * save again; otherwise the path's own name applies, so an older name that
 * breaks the rules never stops the replacement.
 */
function savedLabelOf(target: CredentialReplaceTarget | null): string | null {
  return savableCredentialLabel(target?.savedLabel);
}

// A saved login remains usable even if another tab changed the default.
// Never retry a rejected conditional selection as a regular Make default.
async function selectFirstChatGpt(credentialId: string): Promise<{ success: true; warning?: string }> {
  const result = await setDefaultCredential(credentialId, { onlyIfFirstChatGpt: true }).catch(() => null);
  return result?.success
    ? { success: true }
    : { success: true, warning: CHATGPT_CONNECTION_DEFAULT_WARNING };
}

/**
 * Takes back a connection whose check failed, and once it is gone the agent
 * the controller made with it. That agent would otherwise stay on the default
 * AI, one more for every mistyped key.
 */
async function discardConnection(created: { credentialId: string; agentId?: string | null }) {
  const revoked = await revokeMyCredential(created.credentialId);
  if (revoked.success && created.agentId) {
    await deleteMyAgent(created.agentId).catch(() => undefined);
  }
  return revoked;
}

async function readJsonFile(file: File): Promise<unknown> {
  const contents = await file.text();
  return JSON.parse(contents) as unknown;
}

type UseCredentialsConnectFlowOptions = {
  userPresent: boolean;
  loadCredentials: (options?: { silent?: boolean }) => Promise<void>;
  notifyAiConfigChanged: (reason: string) => void;
  showStatus: (
    message: string,
    intent: "error" | "success" | "warning",
    durationMs?: number,
    options?: { actionLabel?: string; onAction?: () => void; presentation?: "confirmation" },
  ) => void;
  /** Surfaces outside AI Manager pass this so a completion warning can jump there. */
  onOpenAiManager?: () => void;
  /**
   * Whether a credential is the default RIGHT NOW. Replacing has to decide
   * promotion when it finishes, not when the button was pressed: the default
   * can move while the modal is open (another row's "Make default", the chat
   * wizard, a second tab), and promoting on a stale snapshot can retire the
   * live default and leave the workspace with none.
   */
  isCredentialDefault?: (credentialId: string) => boolean;
  /**
   * Whether the connection being made should become the default, read when it
   * is saved: true when the person is choosing their own AI to answer, false
   * to keep the current default, undefined to leave it to the controller
   * (which keeps Instafy AI the default while it can run their turns).
   */
  newConnectionDefault?: () => boolean | undefined;
  offerFirstChatGptDefault?: boolean;
};

type UseCredentialsConnectFlowResult = {
  canManageAiConnections: boolean;
  openConnectModal: () => void;
  /** Add a connection for this device without changing the account's default AI. */
  openConnectModalForDevice: () => void;
  openConnectModalAtStep: (
    step: CredentialsConnectModalStep,
    options?: { returnOnBack?: boolean; fromAgent?: boolean },
  ) => void;
  /**
   * Opens the modal to replace an existing credential rather than add one: an
   * API key at its provider's step, or a ChatGPT sign-in at the ChatGPT step
   * (Sign in again), which then offers only the device sign-in, since the
   * controller replaces a sign-in when that sign-in finishes.
   */
  openConnectModalToReplace: (
    credential: CredentialReplaceTarget,
    step: CredentialsConnectModalStep,
  ) => void;
  connectModalProps: CredentialsConnectModalProps;
};

export function useCredentialsConnectFlow({
  userPresent,
  loadCredentials,
  notifyAiConfigChanged,
  showStatus,
  onOpenAiManager,
  isCredentialDefault,
  newConnectionDefault,
  offerFirstChatGptDefault = false,
}: UseCredentialsConnectFlowOptions): UseCredentialsConnectFlowResult {
  // Both are read when they are needed: the default can move while the modal
  // is open, and before a replacement is tried again.
  const isCredentialDefaultRef = useRef(isCredentialDefault);
  isCredentialDefaultRef.current = isCredentialDefault;
  const newConnectionDefaultRef = useRef(newConnectionDefault);
  newConnectionDefaultRef.current = newConnectionDefault;
  // Capture this setup's intent in the save handlers, including across file reads.
  const [forDevice, setForDevice] = useState(false);
  const newConnectionDefaultOption = useCallback((): { makeDefault?: boolean } => {
    if (forDevice) return { makeDefault: false };
    const makeDefault = newConnectionDefaultRef.current?.();
    return typeof makeDefault === "boolean" ? { makeDefault } : {};
  }, [forDevice]);
  /**
   * The name the person typed, trimmed, or "" when they typed none. A name
   * the controller would refuse is never sent: its sentence shows instead and
   * this gives false. Desktop's import in particular would only say it failed.
   */
  const typedLabelOrRefusal = useCallback(
    (draft: string): string | false => {
      if (!draft.trim()) {
        return "";
      }
      const check = checkCredentialLabel(draft);
      if (check.ok) {
        return check.label;
      }
      showStatus(check.message, "error", 5000);
      return false;
    },
    [showStatus],
  );
  const [connectPending, setConnectPending] = useState(false);
  const [labelDraft, setLabelDraft] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [connectModalOpen, setConnectModalOpen] = useState(false);
  const [connectModalStep, setConnectModalStep] = useState<CredentialsConnectModalStep>("picker");
  const returnOnBackRef = useRef(false);
  // Undefined means no checkbox was offered. Snapshot the choice when a
  // device sign-in starts so a rerender cannot change what was requested.
  const [firstDefault, setFirstDefault] = useState<boolean>();
  const deviceFirstDefault = useRef<boolean | undefined>(undefined);
  // A ref, not state: handleConnectApiKey has a long explicit dependency array,
  // and a state value read inside it would be captured stale — the replace
  // would silently degrade into a plain add, leaving two live credentials with
  // the dead one still default.
  const replaceTargetRef = useRef<CredentialReplaceTarget | null>(null);
  // The name of the ChatGPT sign-in Sign in again replaces, which the
  // ChatGPT step shows while it offers only the device sign-in.
  const [signInAgainOf, setSignInAgainOf] = useState<string | null>(null);
  const [replacingKey, setReplacingKey] = useState<CredentialsConnectModalProps["replacingKey"]>(null);
  const [apiKeyPendingProvider, setApiKeyPendingProvider] = useState<CredentialsConnectApiKeyProvider | null>(null);
  const [openaiApiKeyDraft, setOpenaiApiKeyDraft] = useState("");
  const [openaiLabelDraft, setOpenaiLabelDraft] = useState("");
  const [deepseekApiKeyDraft, setDeepseekApiKeyDraft] = useState("");
  const [deepseekLabelDraft, setDeepseekLabelDraft] = useState("");
  const [zaiApiKeyDraft, setZaiApiKeyDraft] = useState("");
  const [zaiLabelDraft, setZaiLabelDraft] = useState("");
  const [geminiApiKeyDraft, setGeminiApiKeyDraft] = useState("");
  const [geminiLabelDraft, setGeminiLabelDraft] = useState("");
  // The sign-in the device sign-in under way was started to replace, if any,
  // and whether a finished one took its place, so the success line says so.
  const deviceSignInReplacesRef = useRef<string | null>(null);
  const signedInAgainRef = useRef(false);
  const handleDeviceAuthCompleted = useCallback(
    async ({
      credentialId,
      replaced,
      notReplacedReason,
    }: {
      credentialId?: string | null;
      replaced?: boolean | null;
      notReplacedReason?: "different_account" | "account_unknown" | "gone" | null;
    }): Promise<{ success: true; warning?: string }> => {
      const firstChoice = deviceFirstDefault.current;
      if (!credentialId) {
        return {
          success: true,
          warning: CHATGPT_CONNECTION_RESOLUTION_WARNING,
        };
      }

      // Sign in again is the controller's to settle: a sign-in of the same
      // account took the old one's place, name, default and agents when it
      // was saved. Whatever the outcome, Studio promotes and retires nothing
      // here, and the test only reports: a second session for the same row
      // finds the old one gone and must not take the default from the first.
      const replacing = deviceSignInReplacesRef.current !== null;
      const testResult = await testMyCredential(credentialId).catch(() => null);
      if (replacing) {
        if (replaced === true) {
          signedInAgainRef.current = true;
        } else if (notReplacedReason !== "gone") {
          // Another account, one that could not be read, or a controller
          // that does not replace sign-ins and so says nothing: the old one
          // is still there.
          return {
            success: true,
            warning:
              notReplacedReason === "different_account"
                ? CHATGPT_SIGN_IN_OF_ANOTHER_ACCOUNT
                : CHATGPT_SIGN_IN_ADDED_BESIDE,
          };
        }
      }
      if (!testResult?.success || !testResult.ok) {
        const reason = testResult?.success ? testResult.output : testResult?.error;
        return {
          success: true,
          warning: isLimitedCredentialTest(reason)
            ? "ChatGPT is connected, but this account has reached its usage limit. Switch accounts or wait for the limit to reset."
            : CHATGPT_CONNECTION_VERIFICATION_WARNING,
        };
      }
      if (replacing) return { success: true };

      if (firstChoice === true) {
        return selectFirstChatGpt(credentialId);
      }
      if (firstChoice === false || newConnectionDefaultRef.current?.() === false) {
        return { success: true };
      }

      const defaultResult = await setDefaultCredential(credentialId).catch(() => null);
      if (!defaultResult?.success) {
        return {
          success: true,
          warning: CHATGPT_CONNECTION_DEFAULT_WARNING,
        };
      }

      return { success: true };
    },
    [],
  );
  const deviceAuth = useDeviceAuthFlow({ onCompleted: handleDeviceAuthCompleted });
  const completedDeviceAuthSessionRef = useRef<string | null>(null);

  const deviceAuthSession = deviceAuth.session;
  const deviceAuthProvider = deviceAuth.provider;
  const deviceAuthError = deviceAuth.error;
  const deviceAuthBusy = deviceAuth.busy;
  const deviceAuthCompleting = deviceAuth.completing;
  const deviceAuthCompletionWarning = deviceAuth.completionWarning;
  const beginDeviceAuthFlow = deviceAuth.begin;
  const cancelDeviceAuthFlow = deviceAuth.cancel;
  const resetDeviceAuthFlow = deviceAuth.reset;
  const connectInteractionBusy =
    connectPending || deviceAuthBusy || deviceAuthCompleting || apiKeyPendingProvider !== null;

  const canUseDesktopConnect = canUseDesktopCodexAuthJson();
  const desktopCodexAuthJsonStatus = useDesktopCodexAuthJsonStatus(canUseDesktopConnect);
  const canManageAiConnections = runtimeControllerEnabled && Boolean(controllerBaseUrl) && userPresent;

  const resetConnectDrafts = useCallback(() => {
    setLabelDraft("");
    setOpenaiApiKeyDraft("");
    setOpenaiLabelDraft("");
    setDeepseekApiKeyDraft("");
    setDeepseekLabelDraft("");
    setZaiApiKeyDraft("");
    setZaiLabelDraft("");
    setGeminiApiKeyDraft("");
    setGeminiLabelDraft("");
  }, []);

  const closeConnectModal = useCallback(() => {
    replaceTargetRef.current = null;
    setSignInAgainOf(null);
    setReplacingKey(null);
    if (connectInteractionBusy) {
      return;
    }
    setConnectModalOpen(false);
    setForDevice(false);
    setConnectModalStep("picker");
    setShowAdvanced(false);
    resetConnectDrafts();
    if (deviceAuthSession?.status === "pending") {
      void cancelDeviceAuthFlow();
    } else {
      resetDeviceAuthFlow();
    }
    completedDeviceAuthSessionRef.current = null;
  }, [
    cancelDeviceAuthFlow,
    connectInteractionBusy,
    deviceAuthSession,
    resetConnectDrafts,
    resetDeviceAuthFlow,
  ]);

  const openConnectModalAtStep = useCallback(
    (step: CredentialsConnectModalStep, options?: { returnOnBack?: boolean; fromAgent?: boolean; forDevice?: boolean }) => {
      returnOnBackRef.current = options?.returnOnBack === true;
      setForDevice(options?.forDevice === true);
      setFirstDefault(offerFirstChatGptDefault && !options?.fromAgent && !options?.forDevice ? true : undefined);
      replaceTargetRef.current = null;
      setSignInAgainOf(null);
      setReplacingKey(null);
      setConnectModalOpen(true);
      setConnectModalStep(step);
      setShowAdvanced(false);
      resetDeviceAuthFlow();
      completedDeviceAuthSessionRef.current = null;
    },
    [offerFirstChatGptDefault, resetDeviceAuthFlow],
  );

  const openConnectModal = useCallback(() => openConnectModalAtStep("picker"), [openConnectModalAtStep]);
  const openConnectModalForDevice = useCallback(
    () => openConnectModalAtStep("picker", { forDevice: true }),
    [openConnectModalAtStep],
  );

  const openConnectModalToReplace = useCallback(
    (credential: CredentialReplaceTarget, step: CredentialsConnectModalStep) => {
      // Back returns to the connection's row: the chooser would add another.
      openConnectModalAtStep(step, { returnOnBack: true });
      setFirstDefault(undefined);
      replaceTargetRef.current = credential;
      if (step === "codex") {
        setSignInAgainOf(credential.label);
      } else {
        setReplacingKey({ label: credential.label, savedLabel: savedLabelOf(credential) });
      }
    },
    [openConnectModalAtStep],
  );

  // Leaving the provider step abandons the replace. Without this, a replace
  // opened on one provider that lands on another through any step change would
  // retire a healthy credential of the first provider.
  const handleConnectModalStepChange = useCallback((step: CredentialsConnectModalStep) => {
    replaceTargetRef.current = null;
    setSignInAgainOf(null);
    setReplacingKey(null);
    setConnectModalStep(step);
  }, []);

  const handleConnectModalBack = useCallback(() => {
    if (connectInteractionBusy) {
      return;
    }
    // The Connections page already shows the provider choices. Return there
    // without making the user pass through another chooser.
    if (returnOnBackRef.current) {
      closeConnectModal();
      return;
    }
    setConnectModalStep("picker");
    setShowAdvanced(false);
    if (deviceAuthSession?.status === "pending") {
      void cancelDeviceAuthFlow();
    } else {
      resetDeviceAuthFlow();
    }
    completedDeviceAuthSessionRef.current = null;
  }, [cancelDeviceAuthFlow, closeConnectModal, connectInteractionBusy, deviceAuthSession, resetDeviceAuthFlow]);

  const beginDeviceAuth = useCallback(
    async (provider: "codex") => {
      if (!runtimeControllerEnabled || !controllerBaseUrl) {
        showStatus("BYOC needs a configured controller (VITE_CONTROLLER_URL).", "error", 4500);
        return;
      }
      if (!userPresent) {
        showStatus("Sign in to connect credentials.", "error", 3500);
        return;
      }
      if (connectPending) {
        return;
      }

      setConnectPending(true);
      resetDeviceAuthFlow();
      completedDeviceAuthSessionRef.current = null;

      try {
        // Sign in again names the sign-in it replaces; the controller then
        // replaces that one when this one finishes, even if Studio is gone.
        deviceSignInReplacesRef.current = replaceTargetRef.current?.id ?? null;
        // Keep the device setup's opt-out through verification, even if the
        // caller's default preference changes while signing in.
        deviceFirstDefault.current = forDevice ? false : firstDefault;
        await beginDeviceAuthFlow({
          provider,
          replacesCredentialId: deviceSignInReplacesRef.current,
          // Defer selection until verification, even if the included allowance runs out.
          ...(deviceFirstDefault.current !== undefined ? { preserveDefault: true } : {}),
        });
      } finally {
        setConnectPending(false);
      }
    },
    [beginDeviceAuthFlow, connectPending, firstDefault, forDevice, resetDeviceAuthFlow, showStatus, userPresent],
  );

  const cancelDeviceAuthSession = useCallback(async () => {
    if (connectInteractionBusy) {
      return;
    }
    if (!deviceAuthSession) {
      resetDeviceAuthFlow();
      return;
    }
    if (deviceAuthSession.status === "pending") {
      await cancelDeviceAuthFlow();
    } else {
      resetDeviceAuthFlow();
    }
  }, [cancelDeviceAuthFlow, connectInteractionBusy, deviceAuthSession, resetDeviceAuthFlow]);

  useEffect(() => {
    if (!deviceAuthSession) {
      return;
    }
    if (deviceAuthSession.status !== "completed") {
      return;
    }
    if (completedDeviceAuthSessionRef.current === deviceAuthSession.sessionId) {
      return;
    }
    completedDeviceAuthSessionRef.current = deviceAuthSession.sessionId;

    const signedInAgain = signedInAgainRef.current;
    signedInAgainRef.current = false;
    void (async () => {
      await loadCredentials({ silent: true });
      notifyAiConfigChanged("codex_oauth_connected");
      if (deviceAuthCompletionWarning) {
        showStatus(
          deviceAuthCompletionWarning,
          "warning",
          6500,
          onOpenAiManager
            ? {
                actionLabel: "Open AI Manager",
                onAction: onOpenAiManager,
              }
            : undefined,
        );
      } else {
        showStatus(
          signedInAgain ? CHATGPT_SIGNED_IN_AGAIN : "ChatGPT credentials connected.",
          "success",
          3500,
        );
      }
      closeConnectModal();
    })();
  }, [
    closeConnectModal,
    deviceAuthCompletionWarning,
    deviceAuthProvider,
    deviceAuthSession,
    loadCredentials,
    notifyAiConfigChanged,
    onOpenAiManager,
    showStatus,
  ]);

  const finishImport = useCallback(async (result: { credentialId?: string; kind?: string; isDefault?: boolean }) => {
    const selection = firstDefault && result.kind === "codex_auth_json" && result.credentialId && !result.isDefault
      ? await selectFirstChatGpt(result.credentialId)
      : null;
    if (selection?.warning) showStatus(selection.warning, "warning", 6500);
    else showStatus("Codex credentials connected.", "success", 3500);
    setLabelDraft("");
    await loadCredentials({ silent: true });
    notifyAiConfigChanged("codex_connected");
    closeConnectModal();
  }, [closeConnectModal, firstDefault, loadCredentials, notifyAiConfigChanged, showStatus]);

  const handleConnectCodex = useCallback(async () => {
    if (!runtimeControllerEnabled || !controllerBaseUrl) {
      showStatus("BYOC needs a configured controller (VITE_CONTROLLER_URL).", "error", 4500);
      return;
    }
    if (!userPresent) {
      showStatus("Sign in to connect credentials.", "error", 3500);
      return;
    }
    if (connectPending) {
      return;
    }

    if (canUseDesktopConnect) {
      const typedLabel = typedLabelOrRefusal(labelDraft);
      if (typedLabel === false) {
        return;
      }
      setConnectPending(true);
      try {
        const result = await connectDesktopCodexAuthJson({
          label: typedLabel || "Codex on this computer",
          ...(firstDefault === undefined ? newConnectionDefaultOption() : { makeDefault: false }),
        });
        if (!result.success) {
          showStatus(result.error ?? "Unable to save credentials.", "error", 5000);
          return;
        }
        await finishImport(result);
      } catch {
        showStatus("Unable to connect the local Codex login.", "error", 5000);
      } finally {
        setConnectPending(false);
      }
      return;
    }

    void beginDeviceAuth("codex");
  }, [
    beginDeviceAuth,
    canUseDesktopConnect,
    connectPending,
    finishImport,
    firstDefault,
    labelDraft,
    newConnectionDefaultOption,
    showStatus,
    typedLabelOrRefusal,
    userPresent,
  ]);

  // Dev-only: seed this machine's Codex login through the same completion
  // contract as every other connect path (loadCredentials + close, folded into
  // connectPending so the modal locks while it runs).
  // The dev-only seeder always makes the new connection the default.
  const canDevSeedCodex = !forDevice && canUseDevServerCodexAuthJson();
  const handleDevSeedCodex = useCallback(async () => {
    if (forDevice) return;
    if (!userPresent) {
      showStatus("Sign in to connect credentials.", "error", 3500);
      return;
    }
    if (connectPending) {
      return;
    }
    setConnectPending(true);
    try {
      const result = await connectDevServerCodexAuthJson();
      if (!result.success) {
        showStatus(result.error ?? "Unable to save credentials.", "error", 5000);
        return;
      }
      showStatus("Connected this machine's Codex login.", "success", 3500);
      await loadCredentials({ silent: true });
      notifyAiConfigChanged("codex_connected");
      closeConnectModal();
    } catch {
      showStatus("Unable to connect the local Codex login.", "error", 5000);
    } finally {
      setConnectPending(false);
    }
  }, [
    closeConnectModal,
    connectPending,
    forDevice,
    loadCredentials,
    notifyAiConfigChanged,
    showStatus,
    userPresent,
  ]);

  const handleTriggerUpload = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleUploadFile = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) {
        return;
      }
      if (!runtimeControllerEnabled || !controllerBaseUrl) {
        showStatus("BYOC needs a configured controller (VITE_CONTROLLER_URL).", "error", 4500);
        return;
      }
      if (!userPresent) {
        showStatus("Sign in to connect credentials.", "error", 3500);
        return;
      }

      const typedLabel = typedLabelOrRefusal(labelDraft);
      if (typedLabel === false) {
        return;
      }

      setConnectPending(true);
      try {
        const authJson = await readJsonFile(file);
        const result = await createCodexCredential({
          authJson,
          label: typedLabel || "Browser upload",
          ...(firstDefault === undefined ? newConnectionDefaultOption() : { makeDefault: false }),
        });
        if (!result.success) {
          showStatus(result.error ?? "Unable to save credentials.", "error", 5000);
          return;
        }
        await finishImport(result);
      } catch {
        showStatus("Unable to read auth.json from this computer.", "error", 5000);
      } finally {
        setConnectPending(false);
      }
    },
    [
      finishImport,
      firstDefault,
      labelDraft,
      newConnectionDefaultOption,
      showStatus,
      typedLabelOrRefusal,
      userPresent,
    ],
  );

  // Verification failed, so the half-created credential has to go. When that
  // cleanup itself fails, keep the removal on the toast instead of sending the
  // user to AI Connections to finish it by hand.
  const reportUnverifiedCredential = useCallback(
    async (
      created: { credentialId: string; agentId?: string | null },
      message: string,
      durationMs: number,
    ) => {
      const revokeResult = await discardConnection(created);
      if (revokeResult.success) {
        showStatus(message, "error", durationMs);
        return;
      }
      showStatus(
        `${message} The unverified connection could not be removed.`,
        "error",
        durationMs,
        {
          actionLabel: "Remove it",
          onAction: () => {
            void (async () => {
              const retryResult = await discardConnection(created);
              if (!retryResult.success) {
                showStatus(
                  retryResult.error ?? "Unable to remove the unverified connection.",
                  "error",
                  5000,
                );
                return;
              }
              showStatus("Unverified connection removed.", "success", 2500, {
                presentation: "confirmation",
              });
              await loadCredentials({ silent: true });
            })();
          },
        },
      );
    },
    [loadCredentials, showStatus],
  );

  /**
   * Retire the credential this connection replaced, which hands its agents,
   * their backups and the default to this one (`revokeMyCredential`).
   *
   * Order matters and there is only one safe one: create (never default, with
   * no agent of its own) → test → promote → revoke. The controller moves the
   * default with the agents, but one from before `replacementId` takes this
   * for a plain revoke, which promotes nothing: without promoting first, that
   * leaves the workspace with no default at all and drops chat into
   * needs_default.
   *
   * Promotion is decided HERE, from the live list, because the default can
   * move while the modal is open.
   */
  const finalizeCredentialReplacement = useCallback(
    async (replacementId: string) => {
      const target = replaceTargetRef.current;
      replaceTargetRef.current = null;
      if (!target) {
        return;
      }
      const finish = async (): Promise<void> => {
        // Only when the outgoing credential is the live default. A user on
        // managed AI has zero defaults deliberately; promoting here would flip
        // them into BYOC behind their back.
        const promoted = isCredentialDefaultRef.current?.(target.id)
          ? await setDefaultCredential(replacementId).catch(() => null)
          : { success: true };
        const revoked = promoted?.success
          ? await revokeMyCredential(target.id, { replacementId }).catch(() => null)
          : null;
        if (!revoked?.success) {
          // Not "remove it below": that would leave its agents on the default.
          showStatus(
            `Connected, but "${target.label}" could not be replaced yet. Its agents still use it.`,
            "warning",
            7000,
            {
              actionLabel: "Try again",
              onAction: () => {
                void finish().then(async () => {
                  await loadCredentials({ silent: true });
                  notifyAiConfigChanged("connection_replaced");
                });
              },
            },
          );
          return;
        }
        if (revoked.replaced) {
          showStatus("Connection replaced.", "success", 3000);
          return;
        }
        showStatus(
          "Connection replaced. Agents pinned to the old one now use the default. Their backups were cleared.",
          "warning",
          6500,
        );
      };
      await finish();
    },
    [loadCredentials, notifyAiConfigChanged, showStatus],
  );

  const handleConnectApiKey = useCallback(
    async (provider: CredentialsConnectApiKeyProvider): Promise<boolean> => {
      if (!runtimeControllerEnabled || !controllerBaseUrl) {
        showStatus("BYOC needs a configured controller (VITE_CONTROLLER_URL).", "error", 4500);
        return false;
      }
      if (!userPresent) {
        showStatus("Sign in to connect credentials.", "error", 3500);
        return false;
      }
      if (apiKeyPendingProvider) {
        return false;
      }

      const rawKey =
        provider === "openai"
          ? openaiApiKeyDraft
          : provider === "deepseek"
            ? deepseekApiKeyDraft
            : provider === "zai"
              ? zaiApiKeyDraft
              : geminiApiKeyDraft;
      const apiKey = rawKey.trim();
      if (!apiKey) {
        showStatus("Paste your API key first.", "error", 3500);
        return false;
      }

      const draftLabel =
        provider === "openai"
          ? openaiLabelDraft
          : provider === "deepseek"
            ? deepseekLabelDraft
            : provider === "zai"
              ? zaiLabelDraft
              : geminiLabelDraft;
      const typedLabel = typedLabelOrRefusal(draftLabel);
      if (typedLabel === false) {
        return false;
      }
      // A replacement keeps the replaced connection's name unless the person
      // typed another.
      const label =
        typedLabel ||
        savedLabelOf(replaceTargetRef.current) ||
        (provider === "openai"
          ? "OpenAI"
          : provider === "deepseek"
            ? "DeepSeek"
            : provider === "zai"
              ? "z.ai"
              : "Gemini");

      setApiKeyPendingProvider(provider);
      let unverified: { credentialId: string; agentId?: string | null } | null = null;
      try {
        const replacing = replaceTargetRef.current !== null;
        const result = await createCodexCredential({
          authJson: { OPENAI_API_KEY: apiKey },
          label,
          provider,
          // While replacing it is neither the default nor given an agent: both
          // come from the old one, in finalizeCredentialReplacement.
          ...(replacing ? { makeDefault: false, makeAgent: false } : newConnectionDefaultOption()),
        });
        if (!result.success || !result.credentialId) {
          showStatus(result.error ?? "Unable to save credentials.", "error", 5000);
          return false;
        }
        const created = { credentialId: result.credentialId, agentId: result.agentId };
        unverified = created;
        const testResult = await testMyCredential(result.credentialId);
        if (!testResult.success) {
          unverified = null;
          await reportUnverifiedCredential(
            created,
            describeFailedCredentialTest(testResult.error) ?? "Unable to test credential.",
            6500,
          );
          return false;
        }
        if (!testResult.ok) {
          // A refused key needs no more than the sentence below: the proxy's own
          // one speaks of an upstream provider.
          const detail = isRefusedCredentialTest(testResult.output ?? "")
            ? null
            : describeFailedCredentialTest(testResult.output);
          unverified = null;
          await reportUnverifiedCredential(
            created,
            detail
              ? `Credential verification failed: ${detail}`
              : "Credential verification failed. Check the key and retry.",
            7000,
          );
          return false;
        }

        unverified = null;
        if (provider === "openai") {
          setOpenaiApiKeyDraft("");
          setOpenaiLabelDraft("");
        } else if (provider === "deepseek") {
          setDeepseekApiKeyDraft("");
          setDeepseekLabelDraft("");
        } else if (provider === "zai") {
          setZaiApiKeyDraft("");
          setZaiLabelDraft("");
        } else {
          setGeminiApiKeyDraft("");
          setGeminiLabelDraft("");
        }

        if (replaceTargetRef.current) {
          await finalizeCredentialReplacement(result.credentialId);
        } else {
          showStatus("Credential verified.", "success", 3500);
        }
        await loadCredentials({ silent: true });
        notifyAiConfigChanged(`${provider}_api_key_connected`);
        return true;
      } catch (error) {
        if (unverified) {
          await discardConnection(unverified).catch(() => undefined);
        }
        const message = error instanceof Error ? error.message : String(error);
        showStatus(`Unable to connect credential: ${message}`, "error", 5000);
        return false;
      } finally {
        setApiKeyPendingProvider(null);
      }
    },
    [
      apiKeyPendingProvider,
      deepseekApiKeyDraft,
      deepseekLabelDraft,
      geminiApiKeyDraft,
      geminiLabelDraft,
      loadCredentials,
      newConnectionDefaultOption,
      notifyAiConfigChanged,
      openaiApiKeyDraft,
      openaiLabelDraft,
      finalizeCredentialReplacement,
      reportUnverifiedCredential,
      showStatus,
      typedLabelOrRefusal,
      userPresent,
      zaiApiKeyDraft,
      zaiLabelDraft,
    ],
  );

  return {
    canManageAiConnections,
    openConnectModal,
    openConnectModalForDevice,
    openConnectModalAtStep,
    openConnectModalToReplace,
    connectModalProps: {
      canManageAiConnections,
      forDevice,
      canUseDesktopConnect,
      desktopCodexAuthJsonStatus,
      connectModalOpen,
      connectModalStep,
      signInAgainOf,
      replacingKey,
      firstChatGptDefault: firstDefault === undefined
        ? undefined
        : { selected: firstDefault, onChange: setFirstDefault },
      connectPending,
      apiKeyPendingProvider,
      showAdvanced,
      labelDraft,
      openaiApiKeyDraft,
      openaiLabelDraft,
      deepseekApiKeyDraft,
      deepseekLabelDraft,
      zaiApiKeyDraft,
      zaiLabelDraft,
      geminiApiKeyDraft,
      deviceAuthError,
      deviceAuthBusy,
      deviceAuthCompleting,
      deviceAuthProvider,
      deviceAuthSession,
      fileInputRef,
      onClose: closeConnectModal,
      onBack: handleConnectModalBack,
      onStepChange: handleConnectModalStepChange,
      onShowAdvancedChange: setShowAdvanced,
      onLabelDraftChange: setLabelDraft,
      onOpenaiApiKeyDraftChange: setOpenaiApiKeyDraft,
      onOpenaiLabelDraftChange: setOpenaiLabelDraft,
      onDeepseekApiKeyDraftChange: setDeepseekApiKeyDraft,
      onDeepseekLabelDraftChange: setDeepseekLabelDraft,
      onZaiApiKeyDraftChange: setZaiApiKeyDraft,
      onZaiLabelDraftChange: setZaiLabelDraft,
      onGeminiApiKeyDraftChange: setGeminiApiKeyDraft,
      onConnectCodex: handleConnectCodex,
      canDevSeedCodex,
      onDevSeedCodex: () => void handleDevSeedCodex(),
      onBeginDeviceAuth: (provider) => void beginDeviceAuth(provider),
      onCancelDeviceAuthSession: () => void cancelDeviceAuthSession(),
      onTriggerUpload: handleTriggerUpload,
      onUploadFile: (event) => void handleUploadFile(event),
      onConnectApiKey: handleConnectApiKey,
    },
  };
}
