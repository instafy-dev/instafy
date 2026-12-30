import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useManagedAiAllowanceRefresh } from "../../../conversations/managedAiAllowanceRefresh";
import { setViewerConnections, setViewerConnectionsOwner } from "../../../conversations/aiSignIns";
import type { ControllerCredentialListItem } from "../../../sdk/instafy";
import { controllerClient } from "../../../sdk/instafy";
import type { StatusIntent } from "../../../status/useStatus";
import type { AiCredentialsGateState } from "./AiCredentialsStatusBubble";
import { describeManagedAiNextAvailable, isManagedAiAllowanceUsedUp } from "./managedAiAllowance";
import { AI_CONFIG_CHANGED_EVENT } from "./aiConfigEvents";
import {
  defaultAiConnectWizardState,
  readAiConnectWizardState,
  writeAiConnectWizardState,
  type AiConnectWizardMode,
} from "./aiConnectWizardStorage";
import { resolveAiCredentialGateState } from "./credentialGateState";
import { canRestorePersistedAiOnboarding } from "./gettingStartedAiChoices";
import { projectAiNotice, useProjectAiPolicy } from "./useProjectAiPolicy";

const {
  getRequirements: getCredentialRequirements,
  list: listMyCredentials,
  setDefault: setDefaultCredential,
} = controllerClient.credentials;

const CREDENTIAL_GATE_CACHE_TTL_MS = 5 * 60 * 1000;
const CREDENTIAL_GATE_CHECKING_RECHECK_MS = 5_000;
const CREDENTIAL_GATE_REQUEST_TIMEOUT_MS = 8_000;
const CREDENTIAL_GATE_CHECKING_TIMEOUT_MS = 20_000;

type CredentialRequirementState = {
  requiresUserCredentials: boolean | null;
  proxyBackend: string | null;
  hasDefaultCredential: boolean;
  canDefaultFirstChatGpt?: boolean;
  managedAi: {
    enabled: boolean;
    available: boolean;
    label: string;
    modelId?: string | null;
    modelLabel?: string | null;
    creditBurnAmount: number;
    dailyPromptLimit: number;
    dailyPromptsUsed: number;
    remainingPrompts: number | null;
    nextAvailableAt?: string | null;
  } | null;
  error: string | null;
};

type CredentialGateStatusState = {
  status: "unknown" | "loading" | "ready" | "missing" | "needs_default" | "error";
  error: string | null;
};

type CredentialGateCacheEntry = {
  requirements: CredentialRequirementState;
  gateStatus: CredentialGateStatusState;
  updatedAt: number;
};

type ShowStatus = (message: string, intent?: StatusIntent, durationMs?: number) => void;
type RefreshAvailableAgents = (options?: { silent?: boolean }) => void | Promise<void>;

type UseChatCredentialGateOptions = {
  activeProjectId: string | null;
  aiConnectWizardStorageKey: string | null;
  currentUserId: string | null;
  hasUser: boolean;
  /**
   * What the person is sending starts an AI turn that needs their AI
   * connection. Not a message whose agents all run on a turn engine such as
   * Claude Code, which needs none (chatInputAiIntent messageRunsOnTurnEngines).
   */
  inputRequiresAi: boolean;
  pinAiOnboardingToBottom: () => void;
  refreshAvailableAgents: RefreshAvailableAgents;
  runtimeControllerEnabled: boolean;
  showStatus: ShowStatus;
};

const credentialGateCache = new Map<string, CredentialGateCacheEntry>();

function buildCredentialGateCacheKey(userId: string | null, projectId: string | null): string | null {
  const userKey = typeof userId === "string" ? userId.trim() : "";
  const projectKey = typeof projectId === "string" ? projectId.trim() : "";
  if (!userKey || !projectKey) {
    return null;
  }
  return `${userKey}:${projectKey}`;
}

function readCredentialGateCache(cacheKey: string | null): CredentialGateCacheEntry | null {
  if (!cacheKey) {
    return null;
  }
  const cached = credentialGateCache.get(cacheKey) ?? null;
  if (!cached) {
    return null;
  }
  if (Date.now() - cached.updatedAt > CREDENTIAL_GATE_CACHE_TTL_MS) {
    credentialGateCache.delete(cacheKey);
    return null;
  }
  return cached;
}

// Both endpoints behind this cache (/me/credentials and
// /me/credentials/requirements) are user-scoped, so the freshest entry the
// same user resolved in any other space is valid seed data for a new one.
// The live refreshes still run and replace the seed within one round-trip.
function readCredentialGateCacheForUser(userId: string | null): CredentialGateCacheEntry | null {
  const userKey = typeof userId === "string" ? userId.trim() : "";
  if (!userKey) {
    return null;
  }
  const prefix = `${userKey}:`;
  const now = Date.now();
  let freshest: CredentialGateCacheEntry | null = null;
  for (const [key, entry] of credentialGateCache) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    if (now - entry.updatedAt > CREDENTIAL_GATE_CACHE_TTL_MS) {
      credentialGateCache.delete(key);
      continue;
    }
    if (!freshest || entry.updatedAt > freshest.updatedAt) {
      freshest = entry;
    }
  }
  return freshest;
}

function readSeededCredentialGateCache(
  cacheKey: string | null,
  userId: string | null,
): CredentialGateCacheEntry | null {
  return readCredentialGateCache(cacheKey) ?? readCredentialGateCacheForUser(userId);
}

function writeCredentialGateCache(cacheKey: string | null, entry: CredentialGateCacheEntry): void {
  if (!cacheKey) {
    return;
  }
  credentialGateCache.set(cacheKey, entry);
}

function deleteCredentialGateCache(cacheKey: string | null): void {
  if (!cacheKey) {
    return;
  }
  credentialGateCache.delete(cacheKey);
}

function createDefaultCredentialRequirementState(controllerEnabled: boolean): CredentialRequirementState {
  return {
    requiresUserCredentials: controllerEnabled ? null : false,
    proxyBackend: null,
    hasDefaultCredential: false,
    managedAi: null,
    error: null,
  };
}

function createDefaultCredentialGateStatusState(controllerEnabled: boolean): CredentialGateStatusState {
  return {
    status: controllerEnabled ? "unknown" : "ready",
    error: null,
  };
}

function withCredentialGateTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  if (typeof window === "undefined") {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      reject(new Error(`${label} timed out. Retry after the local stack is ready.`));
    }, CREDENTIAL_GATE_REQUEST_TIMEOUT_MS);
    promise.then(
      (value) => {
        window.clearTimeout(timeoutId);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timeoutId);
        reject(error);
      },
    );
  });
}

export function useChatCredentialGate({
  activeProjectId,
  aiConnectWizardStorageKey,
  currentUserId,
  hasUser,
  inputRequiresAi,
  pinAiOnboardingToBottom,
  refreshAvailableAgents,
  runtimeControllerEnabled,
  showStatus,
}: UseChatCredentialGateOptions) {
  const [credentialsBusy, setCredentialsBusy] = useState(false);
  const [availableCredentials, setAvailableCredentials] = useState<ControllerCredentialListItem[]>([]);
  const credentialGateCacheKey = useMemo(
    () => buildCredentialGateCacheKey(currentUserId, activeProjectId),
    [activeProjectId, currentUserId],
  );
  const cachedCredentialGate = useMemo(
    () =>
      runtimeControllerEnabled
        ? readSeededCredentialGateCache(credentialGateCacheKey, currentUserId)
        : null,
    [credentialGateCacheKey, currentUserId, runtimeControllerEnabled],
  );
  const [accountRequirements, setCredentialRequirements] = useState<CredentialRequirementState>(
    () => cachedCredentialGate?.requirements ?? createDefaultCredentialRequirementState(runtimeControllerEnabled),
  );
  const [credentialGateStatus, setCredentialGateStatus] = useState<CredentialGateStatusState>(
    () => cachedCredentialGate?.gateStatus ?? createDefaultCredentialGateStatusState(runtimeControllerEnabled),
  );
  // The cache records what a key resolved live. A seed is another key's
  // answer and stays cached there on its own clock; re-recording it under this
  // key with a fresh clock would keep an aging answer alive for another full
  // TTL and make it the freshest seed for every later space.
  const seededCredentialGateRef = useRef<CredentialGateCacheEntry | null>(cachedCredentialGate);
  // The commit that changes the key still carries the previous key's state,
  // so the key the state belongs to follows one commit behind.
  const [credentialStateKey, setCredentialStateKey] = useState(credentialGateCacheKey);
  const { managedAiInSpace, refetch: refreshPolicy } = useProjectAiPolicy(
    runtimeControllerEnabled && hasUser ? activeProjectId : null, currentUserId,
  );
  // The cache below can seed other spaces. Apply this space's policy only to
  // the view used by the composer, roster, onboarding and held-message retry.
  const credentialRequirements = useMemo<CredentialRequirementState>(() => {
    if (!runtimeControllerEnabled || !activeProjectId || managedAiInSpace === true) return accountRequirements;
    const needsConnection = !accountRequirements.hasDefaultCredential;
    return {
      ...accountRequirements,
      managedAi: null,
      requiresUserCredentials: needsConnection && (managedAiInSpace === "checking" || accountRequirements.requiresUserCredentials === null)
        ? null : needsConnection,
    };
  }, [accountRequirements, activeProjectId, managedAiInSpace, runtimeControllerEnabled]);
  const spaceAiNotice = activeProjectId && runtimeControllerEnabled ? projectAiNotice(managedAiInSpace) : null;
  const credentialsRequired =
    runtimeControllerEnabled && credentialRequirements.requiresUserCredentials !== false;
  const credentialsReady = !credentialsRequired || credentialGateStatus.status === "ready";
  const lastCredentialCheckRef = useRef(0);
  const credentialReadyRef = useRef(credentialsReady);
  const [aiOnboardingOpen, setAiOnboardingOpen] = useState(false);
  const [aiOnboardingMode, setAiOnboardingMode] = useState<AiConnectWizardMode>("default");
  const [aiOnboardingCompletion, setAiOnboardingCompletion] = useState<{
    id: number;
    mode: AiConnectWizardMode;
    storageKey: string | null;
  } | null>(null);
  const [credentialGateCheckingVisible, setCredentialGateCheckingVisible] = useState(false);
  const aiOnboardingBaselineRef = useRef<{
    credentialCount: number;
    defaultCredentialId: string | null;
  } | null>(null);
  const previousAiConnectWizardStorageKeyRef = useRef(aiConnectWizardStorageKey);

  const activeAiCredentials = useMemo(
    () =>
      availableCredentials.filter(
        (credential) =>
          !credential.revokedAt &&
          (credential.kind === "codex_auth_json" || credential.kind === "openai_api_key"),
      ),
    [availableCredentials],
  );
  const defaultAiCredential = useMemo(
    () => activeAiCredentials.find((credential) => credential.isDefault) ?? null,
    [activeAiCredentials],
  );

  useEffect(() => {
    if (!runtimeControllerEnabled) {
      setCredentialRequirements(createDefaultCredentialRequirementState(false));
      setCredentialGateStatus(createDefaultCredentialGateStatusState(false));
      return;
    }
    const cached = readSeededCredentialGateCache(credentialGateCacheKey, currentUserId);
    seededCredentialGateRef.current = cached;
    setCredentialRequirements(cached?.requirements ?? createDefaultCredentialRequirementState(true));
    setCredentialGateStatus(cached?.gateStatus ?? createDefaultCredentialGateStatusState(true));
    setCredentialStateKey(credentialGateCacheKey);
  }, [credentialGateCacheKey, currentUserId, runtimeControllerEnabled]);

  useEffect(() => {
    if (!runtimeControllerEnabled || credentialStateKey !== credentialGateCacheKey) {
      return;
    }
    const requirementsResolved = accountRequirements.requiresUserCredentials !== null;
    const gateResolved = credentialGateStatus.status !== "unknown" && credentialGateStatus.status !== "loading";
    if (!requirementsResolved && !gateResolved) {
      return;
    }
    const existing = readCredentialGateCache(credentialGateCacheKey);
    const nextRequirements = requirementsResolved
      ? accountRequirements
      : (existing?.requirements ?? accountRequirements);
    const nextGateStatus = gateResolved
      ? credentialGateStatus
      : (existing?.gateStatus ?? credentialGateStatus);

    const hasResolvedRequirements = nextRequirements.requiresUserCredentials !== null;
    const hasResolvedGateStatus =
      nextGateStatus.status !== "unknown" && nextGateStatus.status !== "loading";
    if (!hasResolvedRequirements && !hasResolvedGateStatus) {
      return;
    }
    const seed = seededCredentialGateRef.current;
    if (seed && nextRequirements === seed.requirements && nextGateStatus === seed.gateStatus) {
      return;
    }

    writeCredentialGateCache(credentialGateCacheKey, {
      requirements: { ...nextRequirements },
      gateStatus: { ...nextGateStatus },
      updatedAt: Date.now(),
    });
  }, [accountRequirements, credentialGateCacheKey, credentialGateStatus, credentialStateKey, runtimeControllerEnabled]);

  const openAiOnboarding = useCallback((options?: { mode?: AiConnectWizardMode }) => {
    const mode = options?.mode ?? "default";
    if (aiConnectWizardStorageKey) {
      const stored = readAiConnectWizardState(aiConnectWizardStorageKey);
      writeAiConnectWizardState(aiConnectWizardStorageKey, {
        ...(stored ?? defaultAiConnectWizardState()),
        open: true,
        mode,
        updatedAt: Date.now(),
      });
    }
    aiOnboardingBaselineRef.current = {
      credentialCount: activeAiCredentials.length,
      defaultCredentialId: defaultAiCredential?.id ?? null,
    };
    setAiOnboardingMode(mode);
    setAiOnboardingOpen(true);
    pinAiOnboardingToBottom();
  }, [activeAiCredentials.length, aiConnectWizardStorageKey, defaultAiCredential?.id, pinAiOnboardingToBottom]);

  const closeAiOnboarding = useCallback(() => {
    if (aiConnectWizardStorageKey) {
      writeAiConnectWizardState(aiConnectWizardStorageKey, null);
    }
    setAiOnboardingOpen(false);
    setAiOnboardingMode("default");
    aiOnboardingBaselineRef.current = null;
  }, [aiConnectWizardStorageKey]);

  useEffect(() => {
    if (previousAiConnectWizardStorageKeyRef.current === aiConnectWizardStorageKey) {
      return;
    }
    previousAiConnectWizardStorageKeyRef.current = aiConnectWizardStorageKey;
    setAiOnboardingOpen(false);
    setAiOnboardingMode("default");
    aiOnboardingBaselineRef.current = null;
  }, [aiConnectWizardStorageKey]);

  const completeAiOnboarding = useCallback(() => {
    const completedMode = aiOnboardingMode;
    closeAiOnboarding();
    setAiOnboardingCompletion((previous) => ({
      id: (previous?.id ?? 0) + 1,
      mode: completedMode,
      storageKey: aiConnectWizardStorageKey,
    }));
  }, [aiConnectWizardStorageKey, aiOnboardingMode, closeAiOnboarding]);

  useEffect(() => {
    if (!aiOnboardingOpen) {
      return;
    }
    const baseline = aiOnboardingBaselineRef.current;
    if (!baseline) {
      return;
    }
    const currentDefaultId = defaultAiCredential?.id ?? null;
    if (
      activeAiCredentials.length > baseline.credentialCount ||
      currentDefaultId !== baseline.defaultCredentialId
    ) {
      completeAiOnboarding();
    }
  }, [activeAiCredentials.length, aiOnboardingOpen, completeAiOnboarding, defaultAiCredential?.id]);

  const [requirementsPending, setRequirementsPending] = useState(true);
  const requirementsRequest = useRef(0);
  const credentialsRequest = useRef(0);
  const refreshCredentialRequirements = useCallback(async (refused = false) => {
    const request = ++requirementsRequest.current;
    if (!runtimeControllerEnabled) {
      setCredentialRequirements({
        requiresUserCredentials: false,
        proxyBackend: null,
        hasDefaultCredential: false,
        managedAi: null,
        error: null,
      });
      return;
    }
    setRequirementsPending(true);
    if (refused) {
      // The send itself confirmed exhaustion. Keep that explanation even
      // if the follow-up read for the next available time fails.
      setCredentialRequirements(previous => {
        const ai = previous.managedAi;
        if (previous.hasDefaultCredential || !ai?.enabled || ai.dailyPromptLimit <= 0) return previous;
        return {
          ...previous, requiresUserCredentials: true, error: null,
          managedAi: { ...ai, available: false, dailyPromptsUsed: ai.dailyPromptLimit, remainingPrompts: 0 },
        };
      });
    }
    const result = await withCredentialGateTimeout(
      getCredentialRequirements(),
      "AI credential requirements check",
    ).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false as const,
        requiresUserCredentials: false,
        proxyBackend: null,
        hasDefaultCredential: false,
        managedAi: null,
        error: message,
      };
    });
    if (request !== requirementsRequest.current) return;
    setRequirementsPending(false);
    if (!result.success) {
      setCredentialRequirements(previous =>
        !previous.hasDefaultCredential && isManagedAiAllowanceUsedUp(previous.managedAi)
          ? { ...previous }
          : {
              requiresUserCredentials: true,
              proxyBackend: null,
              hasDefaultCredential: false,
              managedAi: null,
              error: result.error ?? "Unable to check credential requirements.",
            });
      return;
    }
    setCredentialRequirements({
      requiresUserCredentials: result.requiresUserCredentials,
      proxyBackend: result.proxyBackend ?? null,
      hasDefaultCredential: result.hasDefaultCredential,
      canDefaultFirstChatGpt: result.canDefaultFirstChatGpt,
      managedAi: result.managedAi ?? null,
      error: result.error ?? null,
    });
  }, [runtimeControllerEnabled]);

  useEffect(() => {
    if (!runtimeControllerEnabled || !hasUser) {
      return;
    }
    // A cached answer is a seed. Neither a previous account nor an older
    // refresh may overwrite the latest result for this signed-in user.
    void refreshCredentialRequirements();
    return () => {
      requirementsRequest.current += 1;
      credentialsRequest.current += 1;
    };
  }, [credentialGateCacheKey, currentUserId, hasUser, refreshCredentialRequirements, runtimeControllerEnabled]);

  useManagedAiAllowanceRefresh(
    runtimeControllerEnabled && hasUser ? currentUserId : null,
    credentialRequirements,
    refreshCredentialRequirements,
    !credentialsReady,
  );

  const refreshCredentials = useCallback(async (options?: { silent?: boolean }) => {
    const request = ++credentialsRequest.current;
    const silent = options?.silent ?? false;
    if (!runtimeControllerEnabled) {
      setCredentialGateStatus({ status: "ready", error: null });
      setAvailableCredentials([]);
      return;
    }
    if (!hasUser) {
      setCredentialGateStatus({ status: "missing", error: null });
      setAvailableCredentials([]);
      return;
    }
    if (!silent) {
      setCredentialGateStatus((previous) => ({
        status: previous.status === "ready" ? "ready" : "loading",
        error: null,
      }));
    }
    const result = await withCredentialGateTimeout(
      listMyCredentials(),
      "AI credential list check",
    ).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return { success: false as const, credentials: [], error: message };
    });
    if (request !== credentialsRequest.current) return;
    if (!result.success) {
      setCredentialGateStatus({
        status: "error",
        error: result.error ?? "Unable to load credentials.",
      });
      return;
    }

    setAvailableCredentials(result.credentials);
    // The chat names the viewer's own connection a turn ran on from this list (11.20).
    setViewerConnections(currentUserId, result.credentials);
    const active = result.credentials.filter(
      (credential) =>
        !credential.revokedAt &&
        (credential.kind === "codex_auth_json" || credential.kind === "openai_api_key"),
    );
    const hasDefault = active.some((credential) => credential.isDefault);

    if (hasDefault) {
      setCredentialGateStatus({ status: "ready", error: null });
      return;
    }
    if (active.length > 0) {
      setCredentialGateStatus({ status: "needs_default", error: null });
      return;
    }
    setCredentialGateStatus({ status: "missing", error: null });
  }, [currentUserId, hasUser, runtimeControllerEnabled]);

  useEffect(() => {
    // Whose connections the chat may name: a list kept for anyone else goes.
    setAvailableCredentials([]);
    setViewerConnectionsOwner(currentUserId);
  }, [currentUserId]);

  useEffect(() => {
    if (!runtimeControllerEnabled) {
      return;
    }
    if (!currentUserId) {
      setAvailableCredentials([]);
      setCredentialGateStatus({ status: "missing", error: null });
      return;
    }
    // A seeded inventory answer must not flip back to "loading" for the
    // round-trip that only confirms it; a cold gate still reports loading.
    const seededStatus = readSeededCredentialGateCache(credentialGateCacheKey, currentUserId)?.gateStatus.status;
    const seeded = seededStatus !== undefined && seededStatus !== "unknown" && seededStatus !== "loading";
    void refreshCredentials({ silent: seeded });
  }, [credentialGateCacheKey, currentUserId, refreshCredentials, runtimeControllerEnabled]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handleAiConfigChanged = () => {
      deleteCredentialGateCache(credentialGateCacheKey);
      void refreshCredentialRequirements();
      void refreshCredentials({ silent: true });
      void refreshAvailableAgents({ silent: true });
    };
    window.addEventListener(AI_CONFIG_CHANGED_EVENT, handleAiConfigChanged as EventListener);
    return () => window.removeEventListener(AI_CONFIG_CHANGED_EVENT, handleAiConfigChanged as EventListener);
  }, [credentialGateCacheKey, refreshAvailableAgents, refreshCredentialRequirements, refreshCredentials]);

  useEffect(() => {
    if (!runtimeControllerEnabled || !inputRequiresAi || credentialsReady) {
      return;
    }
    const now = Date.now();
    if (now - lastCredentialCheckRef.current < 4_000) {
      return;
    }
    lastCredentialCheckRef.current = now;
    void refreshCredentials();
  }, [credentialsReady, inputRequiresAi, refreshCredentials, runtimeControllerEnabled]);

  useEffect(() => {
    const previousReady = credentialReadyRef.current;
    credentialReadyRef.current = credentialsReady;
    if (previousReady || !credentialsReady) {
      return;
    }
    if (aiConnectWizardStorageKey) {
      writeAiConnectWizardState(aiConnectWizardStorageKey, null);
    }
  }, [aiConnectWizardStorageKey, credentialsReady]);

  useEffect(() => {
    if (!runtimeControllerEnabled || !inputRequiresAi || credentialsReady) {
      return;
    }
    const intervalId = window.setInterval(() => void refreshCredentials({ silent: true }), 9_000);
    return () => window.clearInterval(intervalId);
  }, [credentialsReady, inputRequiresAi, refreshCredentials, runtimeControllerEnabled]);


  const handleSetDefaultCredentialFromChat = useCallback(async (credentialId: string) => {
    if (!credentialId || credentialsBusy) {
      return;
    }
    setCredentialsBusy(true);
    try {
      const result = await setDefaultCredential(credentialId);
      if (!result.success) {
        showStatus(result.error ?? "Unable to set default credential.", "error", 4500);
        return;
      }
      showStatus("Default credential updated.", "success", 2500);
      await refreshCredentials();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showStatus(`Unable to set default credential: ${message}`, "error", 4500);
    } finally {
      setCredentialsBusy(false);
    }
  }, [credentialsBusy, refreshCredentials, showStatus]);

  const credentialGateResolution = useMemo(
    () =>
      resolveAiCredentialGateState({
        runtimeControllerEnabled,
        inputRequiresAi,
        credentialsReady,
        currentUserId,
        credentialRequirements: {
          requiresUserCredentials: credentialRequirements.requiresUserCredentials,
          error: credentialRequirements.error,
        },
        credentialGateStatus: {
          status: credentialGateStatus.status,
          error: credentialGateStatus.error,
        },
      }),
    [
      credentialGateStatus.error,
      credentialGateStatus.status,
      credentialRequirements.error,
      credentialRequirements.requiresUserCredentials,
      credentialsReady,
      currentUserId,
      inputRequiresAi,
      runtimeControllerEnabled,
    ],
  );
  const credentialGateState: AiCredentialsGateState | null = credentialGateResolution.state;

  useEffect(() => {
    if (credentialGateState !== "checking") {
      setCredentialGateCheckingVisible(false);
      return;
    }
    const visibleTimeoutId = window.setTimeout(() => setCredentialGateCheckingVisible(true), 300);
    const recheckTimeoutId = window.setTimeout(() => {
      void refreshCredentialRequirements();
      void refreshCredentials({ silent: true });
    }, CREDENTIAL_GATE_CHECKING_RECHECK_MS);
    const failTimeoutId = window.setTimeout(() => {
      setCredentialGateStatus((previous) =>
        previous.status === "ready"
          ? previous
          : {
              status: "error",
              error: "AI connection check timed out. Retry after the local stack is ready.",
            },
      );
    }, CREDENTIAL_GATE_CHECKING_TIMEOUT_MS);
    return () => {
      window.clearTimeout(visibleTimeoutId);
      window.clearTimeout(recheckTimeoutId);
      window.clearTimeout(failTimeoutId);
    };
  }, [credentialGateState, refreshCredentialRequirements, refreshCredentials]);

  // A positive count from the cache can seed the composer, but only a
  // fresh answer can unlock a message that was already refused.
  const heldMessageRetry = useMemo(() => {
    if (requirementsPending || !credentialGateCacheKey || credentialStateKey !== credentialGateCacheKey) {
      return { waitReason: "Checking AI availability…" };
    }
    const checkAgain = () => {
      if (spaceAiNotice) void refreshPolicy();
      void refreshCredentialRequirements();
    };
    const { managedAi, hasDefaultCredential, error } = credentialRequirements;
    if (!hasDefaultCredential && spaceAiNotice) {
      return {
        waitReason: `${spaceAiNotice} Choose a personal AI connection.`, checkAgain,
        canUseAgentConnection: !error && credentialGateStatus.status === "needs_default",
      };
    }
    if (!hasDefaultCredential && isManagedAiAllowanceUsedUp(managedAi)) {
      const next = managedAi?.nextAvailableAt;
      return {
        waitReason: `No Instafy AI prompts left. ${describeManagedAiNextAvailable(next)}`,
        checkAgain: next && Date.parse(next) > Date.now() ? undefined : checkAgain,
      };
    }
    const available = managedAi?.enabled && managedAi.available &&
      (managedAi.dailyPromptLimit === 0 || (managedAi.remainingPrompts ?? 0) > 0);
    if (!error && credentialsReady && (hasDefaultCredential || available)) {
      return { waitReason: null };
    }
    return { waitReason: "Message saved. Couldn’t verify AI availability.", checkAgain };
  }, [credentialGateCacheKey, credentialGateStatus.status, credentialRequirements, credentialStateKey, credentialsReady, refreshCredentialRequirements, refreshPolicy, requirementsPending, spaceAiNotice]);

  const refreshCredentialGate = useCallback(() => {
    deleteCredentialGateCache(credentialGateCacheKey);
    lastCredentialCheckRef.current = 0;
    setCredentialRequirements(createDefaultCredentialRequirementState(runtimeControllerEnabled));
    setCredentialGateStatus(createDefaultCredentialGateStatusState(runtimeControllerEnabled));
    if (activeProjectId && currentUserId && runtimeControllerEnabled) void refreshPolicy();
    void refreshCredentialRequirements();
    void refreshCredentials();
  }, [activeProjectId, credentialGateCacheKey, currentUserId, refreshCredentialRequirements, refreshCredentials, refreshPolicy, runtimeControllerEnabled]);

  const credentialGateStateForBubble =
    credentialGateState === "checking" && !credentialGateCheckingVisible ? null : credentialGateState;
  const credentialGateDetail = credentialGateState === "missing" || credentialGateState === "needs_default"
    ? spaceAiNotice : credentialGateResolution.detail;

  const canRestoreStoredAiOnboarding = useMemo(
    () =>
      canRestorePersistedAiOnboarding({
        runtimeControllerEnabled,
        hasUser,
        requirementsResolved: credentialRequirements.requiresUserCredentials !== null,
        requirementsHasDefaultCredential: credentialRequirements.hasDefaultCredential,
        hydratedDefaultCredentialId: defaultAiCredential?.id ?? null,
      }),
    [
      credentialRequirements.hasDefaultCredential,
      credentialRequirements.requiresUserCredentials,
      defaultAiCredential?.id,
      hasUser,
      runtimeControllerEnabled,
    ],
  );

  useEffect(() => {
    if (!aiConnectWizardStorageKey || aiOnboardingOpen || credentialGateState) {
      return;
    }
    if (!canRestoreStoredAiOnboarding) {
      return;
    }
    const stored = readAiConnectWizardState(aiConnectWizardStorageKey);
    if (!stored?.open) {
      return;
    }
    openAiOnboarding({ mode: stored.mode });
  }, [
    aiConnectWizardStorageKey,
    aiOnboardingOpen,
    canRestoreStoredAiOnboarding,
    credentialGateState,
    openAiOnboarding,
  ]);

  return {
    activeAiCredentials,
    aiOnboardingCompletion,
    aiOnboardingMode,
    aiOnboardingOpen,
    availableCredentials,
    closeAiOnboarding,
    credentialGateDetail,
    spaceAiNotice,
    // The opt-in controls an account-wide choice, even when the current
    // space does not offer a managed turn.
    offerFirstChatGptDefault: accountRequirements.canDefaultFirstChatGpt === true &&
      !accountRequirements.hasDefaultCredential && !availableCredentials.length &&
      accountRequirements.managedAi?.enabled === true && accountRequirements.managedAi.available,
    credentialInventoryStatus: credentialGateStatus.status,
    credentialGateState,
    credentialGateStateForBubble,
    credentialRequirements,
    credentialsBusy,
    credentialsReady,
    heldMessageRetry,
    managedAiAllowanceUsedUp: credentialStateKey === credentialGateCacheKey &&
      !credentialRequirements.hasDefaultCredential && isManagedAiAllowanceUsedUp(credentialRequirements.managedAi),
    defaultAiCredential,
    handleSetDefaultCredentialFromChat,
    openAiOnboarding,
    refreshCredentialGate,
    refreshCredentialRequirements,
    refreshCredentials,
  };
}
