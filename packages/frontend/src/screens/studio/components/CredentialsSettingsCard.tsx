import { useStudioNavigationProtection } from "../../../workspace/StudioDrafts";
import { useStudioEditorDismissal } from "../../../navigation/useStudioEditorDismissal";
import { useStudioGuardedNavigation } from "../../../navigation/StudioDraftNavigationGuard";
import { AgentAvatar } from "../../../components/AgentAvatar";
import { uploadIdentityImage } from "../../../lib/identityImages";
import { PROFILE_BIO_MAX_LENGTH } from "@instafy/sdk/human-profiles";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Brain, CheckCircle, Cpu, EditPencil, MoreHoriz, Trash, Upload, WarningTriangle, Xmark } from "iconoir-react";
import { MenuTrigger } from "react-aria-components";
import { Badge } from "../../../components/Badge";
import { Button, IconButton } from "../../../components/Button";
import { EntityRow } from "../../../components/EntityRow";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { MenuItemContent } from "../../../components/MenuItemContent";
import { OctoMark } from "../../../components/OctoMark";
import { DeepSeekIcon, GeminiIcon, OpenAIIcon, ZaiIcon } from "../../../components/ProviderIcons";
import { Spinner } from "../../../components/Spinner";
import { Text } from "../../../components/Text";
import { StudioMenu, StudioMenuItem, StudioMenuSeparator } from "../../../components/aria/StudioMenu";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import { useAuth } from "../../../providers/AuthProvider";
import {
  type ControllerAgentProfile,
  type ControllerCredentialListItem,
  type CredentialRequirementsResult,
  controllerBaseUrl,
  controllerClient,
  runtimeControllerEnabled,
} from "../../../sdk/instafy";
import { useStatus } from "../../../status/useStatus";
import { textTones } from "../../../styles/typography";
import { useWorkspaceTabs } from "../../../workspace/WorkspaceTabsProvider";
import {
  normalizeCustomAgentAvatarSrc,
} from "../../../utils/agentAvatar";
import { defaultAgentFace, hatchlingSeed, resolveAiFace, type Hatchling } from "../../../utils/aiFace";
import { isReservedBuiltInAgentHandle, normalizeCustomAgentHandle } from "../../../assistants/localBuiltInAssistantCatalog";
import {
  formatCredentialKind,
  resolveCredentialAccountHint,
  resolveCredentialLabel,
} from "../../../utils/credentialFormatting";
import { checkCredentialLabel, savableCredentialLabel } from "../../../utils/credentialLabelRules";
import { PERSISTENT_MODEL_ID } from "../../../ai/modelDefaults";
import {
  AI_PROVIDER_OPTIONS,
  isPersonalOpenAiCredential,
  modelOptionsForProvider,
  normalizeAiModelId,
  normalizeAiProviderId,
  type AiProviderId,
} from "../../../utils/aiProviderModels";
import {
  normalizeReasoningEffort,
  reasoningOptions,
  type AiReasoningEffort,
} from "../../../utils/aiReasoning";
import {
  CredentialsConnectModal,
  type CredentialsConnectApiKeyProvider,
} from "./CredentialsConnectModal";
import { AgentProfileModal, type AgentProfileModalMode } from "./AgentProfileModal";
import {
  clearPendingAgentProfileTarget,
  focusAgentConversationComposer,
  readPendingAgentProfileTarget,
  subscribeAgentProfileTarget,
} from "./agentProfileDeepLink";
import { emitAiConfigChanged } from "./aiConfigEvents";
import { SettingsAddButton } from "./SettingsAddButton";
import {
  StudioListRow,
  StudioListSection,
  StudioListSurface,
} from "./StudioListSection";
import { CredentialsConnectionChoices } from "./CredentialsConnectionChoices";
import { useCredentialsConnectFlow } from "./useCredentialsConnectFlow";
import { CredentialNameField } from "./CredentialNameField";
import { AI_SERVICE_UNREACHABLE, describeFailedCredentialTest, isRefusedCredentialTest } from "./proxyError";
import { useManagedAiAllowanceRefresh } from "../../../conversations/managedAiAllowanceRefresh";
import { canChooseManagedAi, describeManagedAiUnavailable } from "./managedAiAllowance";
import { APPLICATION_FRONTEND_FEATURES } from "../../../features/applicationFrontendFeatureComposition";
import {
  turnEngineAgentAiRequestFields,
  type FrontendTurnEngineAgentAi,
  type TurnEngineAgentAiRequestFields,
} from "../../../features/frontendFeatureModule";
import { useOptionalActiveProjectId } from "../../../projects/ProjectStateProvider";
import { projectAiNotice, type ManagedAiInSpace } from "./useProjectAiPolicy";
import { ConnectionUsage } from "./UsageWindowRows";
import { suggestCreatedReviewer } from "./reviewerPreference";
import type { FetchRuntimeStatusParams, FetchRuntimeStatusResult } from "../../../services/runtimeController/runtimes";
import type { AgentBackupAi } from "@instafy/sdk/agents";
import { setViewerConnections, signInKeyOf } from "../../../conversations/aiSignIns";
import {
  backupChoices,
  backupCountLabel,
  backupRows,
  backupsToSave,
  describeBackupSaveRefusal,
  resolveAgentOwnAi,
  sameBackupList,
  useAgentEditorEngineSignIns,
} from "./agentBackupAis";

function fetchTurnEngineRuntimeStatus(params: FetchRuntimeStatusParams) {
  return controllerClient.runtimes.fetchStatus(params);
}

/**
 * A turn engine an agent's AI can be, beside Instafy AI and the person's own
 * connections (docs/Local-Engine-Turns.md 11.3), as its feature module names
 * it. The editor offers one only where its module says so; an agent that
 * already uses one keeps showing it.
 */
type AgentAiEngine = { id: string; agentAi: FrontendTurnEngineAgentAi };

const AGENT_AI_ENGINES: readonly AgentAiEngine[] = APPLICATION_FRONTEND_FEATURES.turnEngines.flatMap((engine) =>
  engine.agentAi ? [{ id: engine.id, agentAi: engine.agentAi }] : [],
);

/** The turn engines whose own sign-ins can be an agent's backups (docs/Local-Engine-Turns.md 11.20). */
const SIGN_IN_ENGINES = APPLICATION_FRONTEND_FEATURES.turnEngines.filter((engine) => engine.signIns);

const NO_BACKUPS: readonly AgentBackupAi[] = Object.freeze([]);

/** The turn engine an agent's `provider` names, with all it contributes, or null. */
function turnEngineContributionOf(engineId: string | null) {
  return engineId ? APPLICATION_FRONTEND_FEATURES.turnEngines.find((engine) => engine.id === engineId) ?? null : null;
}

/** The engine an agent's `provider` names as its AI, or null for a provider of a connection. */
function agentAiEngineOf(provider: string | null | undefined): AgentAiEngine | null {
  const normalized = (provider ?? "").trim().toLowerCase();
  return normalized ? AGENT_AI_ENGINES.find((engine) => engine.id === normalized) ?? null : null;
}

/**
 * How a list of agents names an agent's AI when it is an engine: the engine's
 * own words for that agent when it has some, else the engine's name; null for
 * a connection or Instafy AI.
 */
function agentAiEngineLabel(agent: ControllerAgentProfile): ReactNode {
  const engine = agentAiEngineOf(agent.provider);
  if (!engine) {
    return null;
  }
  const { AgentLabel } = engine.agentAi;
  return AgentLabel ? <AgentLabel agent={agent} /> : engine.agentAi.label;
}

/** An engine's sentence for a save of an agent's AI the controller refused, or null. */
function describeAgentAiSaveRefusal(result: { code?: string | null; details?: unknown }): string | null {
  const code = result.code?.trim() ?? "";
  if (!code) {
    return null;
  }
  const backupRefusal = describeBackupSaveRefusal(code);
  if (backupRefusal) {
    return backupRefusal;
  }
  for (const engine of AGENT_AI_ENGINES) {
    const sentence = engine.agentAi.describeSaveRefusal({ code, details: result.details ?? null });
    if (sentence) {
      return sentence;
    }
  }
  return null;
}

/**
 * The agent editor's choice of no connection while it also offers an engine:
 * Instafy AI, the AI of an agent with no credential, for a person who has no
 * connection to choose instead.
 */
const INSTAFY_AI_CHOICE = "instafy-ai";

async function resolveTurnEngineControllerUrl(): Promise<string | null> {
  const requestContext = await controllerClient.core.resolveRequestContext(null);
  return requestContext.baseUrl.trim() || null;
}

const {
  create: createMyAgent,
  list: listMyAgents,
  remove: deleteMyAgent,
  update: updateMyAgent,
} = controllerClient.agents;
const {
  clearDefault: clearDefaultCredential,
  createCodex: createCodexCredential,
  getRequirements: getCredentialRequirements,
  list: listMyCredentials,
  rename: renameMyCredential,
  revoke: revokeMyCredential,
  setDefault: setDefaultCredential,
  test: testMyCredential,
} = controllerClient.credentials;

/**
 * A refused rename in plain words, for under the name field. The controller's
 * own sentence for a name it refuses already is; anything else is put simply.
 */
function describeRenameRefusal(result: { error?: string; code?: string | null; status?: number }): string {
  if (result.code === "credential_label_invalid" || result.code === "credential_label_has_email") {
    return result.error?.trim() || "Use a name of 1 to 60 characters on one line.";
  }
  if (result.status === 404) {
    return "This connection was removed, so it can't be renamed.";
  }
  return "The name couldn't be saved. Try again.";
}

/** A connection whose name is a text field, for Rename. */
type CredentialRename = {
  credentialId: string;
  draft: string;
  /** Why the last save was refused, or null. */
  error: string | null;
  pending: boolean;
  /** Where focus goes when the field closes: the row's Rename button, or its menu on a narrow screen. */
  returnFocusTo: "button" | "menu";
};

function normalizeAgentHandle(raw: string): string | null {
  return normalizeCustomAgentHandle(raw);
}

function resolveCredentialProviderId(
  credential: Pick<ControllerCredentialListItem, "kind" | "metadata">,
): AiProviderId {
  if (credential.kind === "codex_auth_json") {
    return "openai";
  }

  const metadata = credential.metadata as Record<string, unknown> | null | undefined;
  const provider = typeof metadata?.["provider"] === "string" ? String(metadata?.["provider"]) : "";
  const normalized = provider.trim().toLowerCase();
  if (normalized === "deepseek") {
    return "deepseek";
  }
  if (normalized === "zai" || normalized === "z.ai") {
    return "zai";
  }
  if (
    normalized === "gemini" ||
    normalized === "google" ||
    normalized === "google-ai" ||
    normalized === "google_gemini" ||
    normalized === "google-gemini"
  ) {
    return "gemini";
  }
  return "openai";
}

const AI_MODE_ERROR_MAX_CHARS = 150;
const AI_MANAGER_ROW_CLASS_NAME =
  "!rounded-none border-0 px-4 py-3 hover:bg-slate-50 dark:hover:bg-slate-900/45";
const AI_MANAGER_ICON_CLASS_NAME =
  "inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-600 dark:bg-slate-900 dark:text-slate-300";
// A page's name inside a sentence, pressed like a link, as on Secrets. It keeps
// the sentence's own size and line height, and the preflight leaves buttons on
// the default cursor.
const PAGE_LINK_CLASS_NAME = [
  textTones.accent,
  "cursor-pointer rounded-sm font-medium underline underline-offset-2 hover:text-primary-700 dark:hover:text-primary-300",
  "focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-primary-300/80 dark:focus-visible:ring-offset-slate-950",
].join(" ");
type CredentialTestFeedbackStatus = "ok" | "fail" | "needs_reconnect";
type CredentialTestFeedback = {
  status: CredentialTestFeedbackStatus;
  testedAt: number;
  detail?: string | null;
};

function formatAiModeErrorDetail(raw: string | null | undefined): string {
  const normalized = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!normalized) {
    // Nothing says why the check failed, so this claims no more than that.
    return "Instafy couldn't check its AI service right now.";
  }

  const lowered = normalized.toLowerCase();
  if (
    lowered.includes("proxy request failed") ||
    lowered.includes("connection refused") ||
    lowered.includes("/healthz")
  ) {
    return AI_SERVICE_UNREACHABLE;
  }

  const compact = normalized.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (compact.length <= AI_MODE_ERROR_MAX_CHARS) {
    return compact;
  }
  return `${compact.slice(0, AI_MODE_ERROR_MAX_CHARS - 1).trimEnd()}…`;
}

/**
 * Reconnect-in-place re-uploads an auth.json, so it only exists for that kind.
 * It is in place when the upload is of the sign-in's own ChatGPT account: the
 * controller then gives it that sign-in's default, agents and backups.
 */
function canReconnectCredentialInPlace(
  credential: { kind?: string | null } | null | undefined,
): boolean {
  return credential?.kind === "codex_auth_json";
}

/**
 * Everything else is an API key, which cannot be re-uploaded — it is replaced:
 * a new key is entered, verified, promoted if the old one was the default, and
 * only then is the old one retired, which hands the new one its agents and
 * their backups. The copy on the row derives from the same two predicates as
 * the buttons, so they cannot drift apart again.
 */
/** The API-key step a replacement for this credential should open on. */
function connectStepForCredential(
  credential: Pick<ControllerCredentialListItem, "kind" | "metadata">,
): CredentialsConnectApiKeyProvider {
  const provider = resolveCredentialProviderId(credential);
  return provider === "deepseek" || provider === "zai" || provider === "gemini"
    ? provider
    : "openai";
}

/**
 * Any live ChatGPT or Codex login is made again with a device code, which
 * replaces it in place. That is the lasting repair of an imported or uploaded
 * auth.json: it shares its login with Codex on the computer it came from, and
 * the device sign-in is Instafy's own. Reconnect stays beside it.
 */
function canSignInAgainWithDevice(credential: ControllerCredentialListItem): boolean {
  return !credential.revokedAt && credential.kind === "codex_auth_json";
}

function canReplaceCredential(
  credential: { kind?: string | null; revokedAt?: string | null } | null | undefined,
): boolean {
  return Boolean(credential) && !credential?.revokedAt && !canReconnectCredentialInPlace(credential);
}

/**
 * Reconnect that could not take the old sign-in's place, so Studio retired the
 * old one itself: the controller could not read which ChatGPT account one of
 * them is of, or it is one that does not replace uploads and said nothing.
 */
const RECONNECTED_BESIDE =
  "Credential reconnected. Agents pinned to the old one now use the default. Their backups were cleared.";

/** The same, when the upload is of another ChatGPT account than the old sign-in. */
const RECONNECTED_TO_ANOTHER_ACCOUNT =
  "Credential reconnected with a different ChatGPT account. Agents pinned to the old one now use the default. Their backups were cleared.";

/** What to do about a refused connection, in the words of its row's own button. */
function describeRefusedCredential(credential: ControllerCredentialListItem | null | undefined): string {
  if (credential && canSignInAgainWithDevice(credential)) {
    return "This sign-in no longer works. Sign in again, then test it.";
  }
  return canReconnectCredentialInPlace(credential)
    ? "This sign-in no longer works. Reconnect it, then test it."
    : "This key no longer works. Replace it with a new one.";
}

function resolveCredentialTestFailureFeedback(
  raw: string | null | undefined,
  credential: ControllerCredentialListItem | null | undefined,
): Omit<CredentialTestFeedback, "testedAt"> {
  if (raw && isRefusedCredentialTest(raw)) {
    return { status: "needs_reconnect", detail: describeRefusedCredential(credential) };
  }
  return { status: "fail", detail: describeFailedCredentialTest(raw) };
}

function resolveAgentAvatarUrlDraftFromSeed(seed: string | null | undefined): string {
  return normalizeCustomAgentAvatarSrc(seed) ?? "";
}

/** The hatchling a saved agent wears now; null when its face is a picture (or Octo). */
function savedAgentHatchling(agent: ControllerAgentProfile): Hatchling | null {
  const face = resolveAiFace({ handle: agent.handle, avatarSeed: agent.avatarSeed, agentId: agent.id });
  return face.kind === "hatchling" ? face.n : null;
}

function resolveCredentialTestStatusLabel(status: CredentialTestFeedbackStatus): string {
  if (status === "ok") {
    return "Verified";
  }
  if (status === "needs_reconnect") {
    return "Needs reconnect";
  }
  return "Failed";
}

function CredentialTestStatusIcon({ status }: { status: CredentialTestFeedbackStatus }) {
  if (status === "ok") {
    return <CheckCircle className="h-4 w-4" aria-hidden="true" />;
  }
  if (status === "needs_reconnect") {
    return <WarningTriangle className="h-4 w-4" aria-hidden="true" />;
  }
  return (
    <span
      className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-rose-500/40"
      aria-hidden="true"
    >
      <Xmark className="h-3.5 w-3.5" aria-hidden="true" />
    </span>
  );
}

async function readCredentialJsonFile(file: File): Promise<unknown> {
  const contents = await file.text();
  return JSON.parse(contents) as unknown;
}

function readRequirements(): Promise<CredentialRequirementsResult> {
  return getCredentialRequirements().catch((error: unknown) => {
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
}

export type AiSettingsSection = "connections" | "agents";
interface CredentialsSettingsCardProps {
  section?: AiSettingsSection;
  onOpenAgentProfile?: () => void;
  managedAiInSpace?: ManagedAiInSpace;
}

export function CredentialsSettingsCard(props: CredentialsSettingsCardProps) {
  const { user } = useAuth();
  return <UserCredentialsSettingsCard key={user?.id ?? "signed-out"} {...props} />;
}

function UserCredentialsSettingsCard({ section = "connections", onOpenAgentProfile, managedAiInSpace = true }: CredentialsSettingsCardProps) {
  const { user } = useAuth();
  const activeProjectId = useOptionalActiveProjectId();
  const mounted = useRef(true);
  const agentSaveLock = useRef(false);
  const uploadedAgentPicture = useRef<{ file: File; ownerId: string; url: string } | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const { showStatus } = useStatus();
  const { openConversationTab, openPanelTab, requestUrlPush } = useWorkspaceTabs();
  const openSecrets = useCallback(() => {
    requestUrlPush();
    openPanelTab("secrets", { activate: true });
  }, [openPanelTab, requestUrlPush]);

  const [credentials, setCredentials] = useState<ControllerCredentialListItem[]>([]);
  const [agents, setAgents] = useState<ControllerAgentProfile[]>([]);
  const [credentialRequirements, setCredentialRequirements] = useState<CredentialRequirementsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [actionPendingId, setActionPendingId] = useState<string | null>(null);
  const [agentActionPendingId, setAgentActionPendingId] = useState<string | null>(null);
  const [agentProfileModal, setAgentProfileModal] = useState<
    | { mode: AgentProfileModalMode; agentId?: string; focusSignIn?: boolean; returnConversationId?: string; reviewProjectId?: string | null }
    | null
  >(null);
  const [agentHandleDraft, setAgentHandleDraft] = useState("");
  const [agentNameDraft, setAgentNameDraft] = useState("");
  const [agentAvatarUrlDraft, setAgentAvatarUrlDraft] = useState("");
  const [agentAvatarFileDraft, setAgentAvatarFileDraft] = useState<File | null>(null);
  const [agentFaceDraft, setAgentFaceDraft] = useState<Hatchling | null>(null);
  const [agentBioDraft, setAgentBioDraft] = useState("");
  const [agentDescriptionDraft, setAgentDescriptionDraft] = useState("");
  const [agentCredentialDraft, setAgentCredentialDraft] = useState<string | null>(null);
  const [agentProviderDraft, setAgentProviderDraft] = useState<AiProviderId>("openai");
  /** The turn engine chosen as the agent's AI, or null for Instafy AI or a connection. */
  const [agentEngineDraft, setAgentEngineDraft] = useState<string | null>(null);
  /** What that engine's own fields set since it was chosen or the editor opened, or null for nothing. */
  const [agentEngineFields, setAgentEngineFields] = useState<TurnEngineAgentAiRequestFields | null>(null);
  const [agentModelDraft, setAgentModelDraft] = useState<string | null>(null);
  // undefined preserves the saved choice. null explicitly returns to Default.
  const [agentReasoningDraft, setAgentReasoningDraft] = useState<AiReasoningEffort | null>();
  /** The Backups list as the editor changed it, or null while it shows what the agent saved. */
  const [agentBackupsDraft, setAgentBackupsDraft] = useState<readonly AgentBackupAi[] | null>(null);
  const [agentCredentialDirty, setAgentCredentialDirty] = useState(false);
  const [agentModelDirty, setAgentModelDirty] = useState(false);
  const [credentialTestPendingId, setCredentialTestPendingId] = useState<string | null>(null);
  const [credentialTestFeedback, setCredentialTestFeedback] = useState<Record<string, CredentialTestFeedback>>({});
  const [mobileCredentialMenuId, setMobileCredentialMenuId] = useState<string | null>(null);
  const [credentialRename, setCredentialRename] = useState<CredentialRename | null>(null);
  // The field open now, for a save that ends after the person moved on.
  const credentialRenameRef = useRef(credentialRename);
  credentialRenameRef.current = credentialRename;
  const renameFocusReturnRef = useRef<Pick<CredentialRename, "credentialId" | "returnFocusTo"> | null>(null);
  const reconnectFileInputRef = useRef<HTMLInputElement | null>(null);
  const reconnectCredentialIdRef = useRef<string | null>(null);

  const activeCredentials = useMemo(() => {
    return credentials.filter((credential) => !credential.revokedAt);
  }, [credentials]);

  const codexCredentials = useMemo(() => {
    return activeCredentials.filter(
      (credential) => credential.kind === "codex_auth_json" || credential.kind === "openai_api_key"
    );
  }, [activeCredentials]);

  const { octoAgent, botAgents } = useMemo(() => {
    let octo: ControllerAgentProfile | null = null;
    const bots: ControllerAgentProfile[] = [];
    for (const agent of agents) {
      if ((agent.handle ?? "").toLowerCase() === "octo") {
        octo = agent;
        continue;
      }
      bots.push(agent);
    }
    return { octoAgent: octo, botAgents: bots };
  }, [agents]);
  // @octo's AI when it is not a connection, such as Claude Code
  // (docs/Local-Engine-Turns.md 11.3): the list names it as it names a bot's.
  const octoAiLabel = octoAgent ? agentAiEngineLabel(octoAgent) : null;
  // And how many backups it lists after its AI (11.20).
  const octoBackupsLabel = octoAgent ? backupCountLabel(octoAgent.backupAis) : null;
  // A new bot's face, and the one a bot gets back when its picture is
  // removed: the hatchling the owner's picture-less bots wear least, counting
  // down from 8 (docs/Brand.md, "Octo's hatchlings").
  const defaultBotFace = useMemo(
    () => defaultAgentFace(botAgents.flatMap((agent) => savedAgentHatchling(agent) ?? [])),
    [botAgents],
  );

  const credentialsById = useMemo(() => {
    const lookup = new Map<string, ControllerCredentialListItem>();
    for (const credential of credentials) {
      lookup.set(credential.id, credential);
    }
    return lookup;
  }, [credentials]);
  // Octo's row names the connection it pins only beside its backups, which
  // back that connection up; its engine, as for any agent, always.
  const octoPinnedCredential = octoAgent?.credentialId ? credentialsById.get(octoAgent.credentialId) ?? null : null;
  const octoListedAiLabel =
    octoAiLabel ?? (octoBackupsLabel && octoPinnedCredential ? resolveCredentialLabel(octoPinnedCredential) : null);

  const requirementsRequest = useRef(0);
  const refreshRequirements = useCallback(async () => {
    const request = ++requirementsRequest.current;
    const result = await readRequirements();
    if (mounted.current && request === requirementsRequest.current) setCredentialRequirements(result);
  }, []);
  useManagedAiAllowanceRefresh(
    runtimeControllerEnabled && controllerBaseUrl ? user?.id ?? null : null,
    credentialRequirements,
    refreshRequirements,
  );

  const loadCredentials = useCallback(
    async (options?: { silent?: boolean }) => {
      if (!runtimeControllerEnabled || !controllerBaseUrl) {
        setCredentials([]);
        setAgents([]);
        setCredentialRequirements(null);
        return;
      }
      if (!user) {
        setCredentials([]);
        setAgents([]);
        setCredentialRequirements(null);
        return;
      }
      if (!options?.silent) {
        setLoading(true);
      }
      const request = ++requirementsRequest.current;
      const [result, agentsResult, requirementsResult] = await Promise.all([
        listMyCredentials().catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          return { success: false as const, credentials: [], error: message };
        }),
        listMyAgents().catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          return { success: false as const, agents: [], error: message };
        }),
        readRequirements(),
      ]);
      if (result.success) {
        setCredentials(result.credentials);
        // The chat names the viewer's own connection a turn ran on from it (11.20).
        setViewerConnections(user.id, result.credentials);
      } else if (!options?.silent) {
        showStatus(result.error ?? "Unable to load credentials.", "error", 4500);
      }

      if (agentsResult.success) {
        setAgents(agentsResult.agents);
      } else if (!options?.silent) {
        showStatus(agentsResult.error ?? "Unable to load bots.", "error", 4500);
      }
      if (request === requirementsRequest.current) setCredentialRequirements(requirementsResult);
      if (!options?.silent) {
        setLoading(false);
      }
    },
    [showStatus, user]
  );

  useEffect(() => {
    void loadCredentials({ silent: true });
  }, [loadCredentials]);

  const notifyAiConfigChanged = useCallback((reason: string) => {
    emitAiConfigChanged(reason);
  }, []);

  const {
    canManageAiConnections,
    openConnectModal,
    openConnectModalAtStep,
    openConnectModalToReplace,
    connectModalProps,
  } = useCredentialsConnectFlow({
    userPresent: Boolean(user),
    loadCredentials,
    notifyAiConfigChanged,
    showStatus,
    // Read at finalize time, not when the button was pressed: the default can
    // move while the connect modal is open.
    isCredentialDefault: (credentialId: string) =>
      Boolean(credentialsById.get(credentialId)?.isDefault),
    // Older controllers and anyone who already chose a connection keep the
    // existing save-only flow. The controller checks again after sign-in.
    offerFirstChatGptDefault: section === "connections" && !activeCredentials.length &&
      credentialRequirements?.success === true && credentialRequirements.canDefaultFirstChatGpt === true &&
      !credentialRequirements.hasDefaultCredential && credentialRequirements.managedAi?.enabled === true &&
      credentialRequirements.managedAi.available,
    // Adding a second sign-in here, including a device login, never moves
    // existing chats to it. Make default on the new row does.
    newConnectionDefault: () => codexCredentials.some((credential) => credential.isDefault) ||
      (credentialRequirements?.success && (credentialRequirements.hasDefaultCredential ||
        (credentialRequirements.managedAi?.enabled && credentialRequirements.managedAi.available)))
      ? false : undefined,
  });

  useStudioNavigationProtection(connectModalProps.connectModalOpen, "AI connection setup",
    connectModalProps.connectPending || connectModalProps.deviceAuthCompleting || connectModalProps.apiKeyPendingProvider
      ? undefined : connectModalProps.onClose);

  const handleTestCredential = useCallback(
    async (credentialId: string) => {
      if (credentialTestPendingId) {
        return;
      }
      const credential = credentialsById.get(credentialId);
      setCredentialTestPendingId(credentialId);
      setCredentialTestFeedback((prev) => {
        if (!prev[credentialId]) {
          return prev;
        }
        const next = { ...prev };
        delete next[credentialId];
        return next;
      });
      try {
        const result = await testMyCredential(credentialId);
        if (!result.success) {
          const feedback = resolveCredentialTestFailureFeedback(result.error, credential);
          setCredentialTestFeedback((prev) => ({
            ...prev,
            [credentialId]: { ...feedback, testedAt: Date.now() },
          }));
          return;
        }
        if (result.ok) {
          setCredentialTestFeedback((prev) => ({
            ...prev,
            [credentialId]: { status: "ok", testedAt: Date.now(), detail: null },
          }));
          return;
        }
        const feedback = resolveCredentialTestFailureFeedback(result.output, credential);
        setCredentialTestFeedback((prev) => ({
          ...prev,
          [credentialId]: { ...feedback, testedAt: Date.now() },
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const feedback = resolveCredentialTestFailureFeedback(message, credential);
        setCredentialTestFeedback((prev) => ({
          ...prev,
          [credentialId]: { ...feedback, testedAt: Date.now() },
        }));
      } finally {
        setCredentialTestPendingId(null);
      }
    },
    [credentialTestPendingId, credentialsById],
  );

  const handleMakeDefault = useCallback(
    async (credentialId: string) => {
      if (actionPendingId) {
        return;
      }
      setActionPendingId(credentialId);
      try {
        const result = await setDefaultCredential(credentialId);
        if (!result.success) {
          showStatus(result.error ?? "Unable to set default credential.", "error", 4500);
          return;
        }
        showStatus("Default credential updated.", "success", 2500);
        await loadCredentials({ silent: true });
        notifyAiConfigChanged("credential_default_changed");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        showStatus(`Unable to set default credential: ${message}`, "error", 4500);
      } finally {
        setActionPendingId(null);
      }
    },
    [actionPendingId, loadCredentials, notifyAiConfigChanged, showStatus]
  );

  const handleUseManagedAi = useCallback(async () => {
    if (actionPendingId) {
      return;
    }
    setActionPendingId("managed-ai");
    try {
      const result = await clearDefaultCredential();
      if (!result.success) {
        showStatus(result.error ?? "Unable to switch to Instafy AI.", "error", 4500);
        return;
      }
      showStatus("Instafy AI is now active.", "success", 2500);
      await loadCredentials({ silent: true });
      notifyAiConfigChanged("credential_default_cleared");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showStatus(`Unable to switch to Instafy AI: ${message}`, "error", 4500);
    } finally {
      setActionPendingId(null);
    }
  }, [actionPendingId, loadCredentials, notifyAiConfigChanged, showStatus]);

  const handleRevoke = useCallback(
    async (credentialId: string) => {
      if (actionPendingId) {
        return;
      }
      if (typeof window !== "undefined") {
        const credential = credentialsById.get(credentialId) ?? null;
        const label = credential ? resolveCredentialLabel(credential) : `Credential ${credentialId.slice(0, 8)}`;
        const kind = credential ? formatCredentialKind(credential) : "AI credential";
        const hint = credential ? resolveCredentialAccountHint(credential) : null;
        const detail = [kind, hint].filter(Boolean).join(" · ");
        // The controller moves its agents to the default, which has no backups.
        // Without a personal default, that is Instafy AI.
        const next = credential?.isDefault ? "Instafy AI" : "your default AI";
        const confirmed = window.confirm(
          `Remove ${label}${detail ? ` (${detail})` : ""}?\n\nAgents that use it switch to ${next} and lose their backups. Work running on it now will fail.`,
        );
        if (!confirmed) {
          return;
        }
      }
      setActionPendingId(credentialId);
      try {
        const result = await revokeMyCredential(credentialId);
        if (!result.success) {
          showStatus(result.error ?? "Unable to revoke credential.", "error", 4500);
          return;
        }
        showStatus("Credential removed.", "success", 2500);
        await loadCredentials({ silent: true });
        notifyAiConfigChanged("credential_removed");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        showStatus(`Unable to revoke credential: ${message}`, "error", 4500);
      } finally {
        setActionPendingId(null);
      }
    },
    [actionPendingId, credentialsById, loadCredentials, notifyAiConfigChanged, showStatus]
  );

  const beginRename = useCallback(
    (credentialId: string, returnFocusTo: CredentialRename["returnFocusTo"]) => {
      const credential = credentialsById.get(credentialId) ?? null;
      if (!credential || credential.revokedAt) {
        return;
      }
      setCredentialRename({
        credentialId,
        draft: resolveCredentialLabel(credential),
        error: null,
        pending: false,
        returnFocusTo,
      });
    },
    [credentialsById],
  );

  // Closes the field only while it is still this connection's: a save that
  // ends after the person opened another row's field leaves that one open.
  const closeRename = useCallback((rename: CredentialRename) => {
    if (credentialRenameRef.current?.credentialId !== rename.credentialId) {
      return;
    }
    renameFocusReturnRef.current = { credentialId: rename.credentialId, returnFocusTo: rename.returnFocusTo };
    setCredentialRename(null);
  }, []);

  // Back to what opened the field once it is gone and the row's actions show again.
  useEffect(() => {
    const target = renameFocusReturnRef.current;
    if (credentialRename || !target) {
      return;
    }
    renameFocusReturnRef.current = null;
    const control = target.returnFocusTo === "button" ? "rename" : "menu";
    document
      .querySelector<HTMLElement>(`[data-testid="credentials-connection-${control}-${target.credentialId}"]`)
      ?.focus();
  }, [credentialRename]);

  const handleSaveRename = useCallback(async () => {
    const rename = credentialRename;
    if (!rename || rename.pending) {
      return;
    }
    const credential = credentialsById.get(rename.credentialId) ?? null;
    const check = checkCredentialLabel(rename.draft);
    const name = check.ok ? check.label : rename.draft.trim();
    // Nothing to save when the name reads as it did.
    if (!credential || name === resolveCredentialLabel(credential)) {
      closeRename(rename);
      return;
    }
    // A name the controller would refuse is not sent; its sentence shows here.
    if (!check.ok) {
      setCredentialRename({ ...rename, error: check.message });
      return;
    }
    setCredentialRename({ ...rename, pending: true, error: null });
    const result = await renameMyCredential(rename.credentialId, name).catch((error: unknown) => ({
      success: false as const,
      error: error instanceof Error ? error.message : String(error),
      code: null,
      status: undefined,
      credential: undefined,
    }));
    if (!mounted.current) {
      return;
    }
    if (!result.success || !result.credential) {
      const error = describeRenameRefusal(result);
      setCredentialRename((current) =>
        current?.credentialId === rename.credentialId ? { ...current, pending: false, error } : current,
      );
      return;
    }
    const renamed = result.credential;
    setCredentials((current) => current.map((entry) => (entry.id === renamed.id ? renamed : entry)));
    closeRename(rename);
    // Agents still named after the connection took the new name too.
    await loadCredentials({ silent: true });
    notifyAiConfigChanged("credential_renamed");
  }, [closeRename, credentialRename, credentialsById, loadCredentials, notifyAiConfigChanged]);

  const handleTriggerReconnectCredential = useCallback(
    (credentialId: string) => {
      if (actionPendingId || credentialTestPendingId) {
        return;
      }
      reconnectCredentialIdRef.current = credentialId;
      reconnectFileInputRef.current?.click();
    },
    [actionPendingId, credentialTestPendingId],
  );

  const handleReconnectCredentialFile = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0] ?? null;
      event.target.value = "";
      if (!file) {
        return;
      }

      const credentialId = reconnectCredentialIdRef.current;
      reconnectCredentialIdRef.current = null;
      if (!credentialId) {
        return;
      }

      const credential = credentialsById.get(credentialId) ?? null;
      if (!credential || credential.kind !== "codex_auth_json") {
        showStatus("This connection cannot be reconnected with auth.json.", "error", 4500);
        return;
      }
      if (actionPendingId) {
        return;
      }

      setActionPendingId(credentialId);
      try {
        const authJson = await readCredentialJsonFile(file);
        const result = await createCodexCredential({
          authJson,
          // Its own name when the controller would save it again, so an
          // older name that breaks the rules does not stop the reconnect.
          label: savableCredentialLabel(credential.label) ?? "Browser upload",
          makeDefault: credential.isDefault,
          // The sign-in this one reconnects. Of the same ChatGPT account, the
          // controller puts it in that one's place as it saves it: it keeps
          // the default, the agents and their backups, and retires the old
          // one itself.
          replacesCredentialId: credentialId,
        });
        if (!result.success || !result.credentialId) {
          showStatus(result.error ?? "Unable to reconnect credential.", "error", 5000);
          // A refusal can mean the sign-in is no longer one of the person's,
          // removed in another tab for one: show the list as it is now.
          await loadCredentials({ silent: true });
          return;
        }

        if (result.replaced === true) {
          showStatus("Credential reconnected.", "success", 3000);
        } else {
          // Another ChatGPT account, one that could not be read, or a
          // controller that does not replace uploads and so says nothing:
          // the new sign-in was saved beside the old one. The old one is
          // retired here, as before, which moves its agents to the default,
          // so the toast says so.
          const revokeResult = await revokeMyCredential(credentialId);
          if (!revokeResult.success) {
            showStatus(
              revokeResult.error
                ? `Credential reconnected, but the old one could not be removed: ${revokeResult.error}`
                : "Credential reconnected, but the old one could not be removed.",
              "error",
              6500,
            );
          } else {
            showStatus(
              result.notReplacedReason === "different_account"
                ? RECONNECTED_TO_ANOTHER_ACCOUNT
                : RECONNECTED_BESIDE,
              "warning",
              6500,
            );
          }
        }
        setCredentialTestFeedback((prev) => {
          if (!prev[credentialId]) {
            return prev;
          }
          const next = { ...prev };
          delete next[credentialId];
          return next;
        });
        await loadCredentials({ silent: true });
        notifyAiConfigChanged("credential_reconnected");
      } catch {
        showStatus("Unable to read auth.json from this computer.", "error", 5000);
      } finally {
        setActionPendingId(null);
      }
    },
    [actionPendingId, credentialsById, loadCredentials, notifyAiConfigChanged, showStatus],
  );

  const closeAgentProfileModal = useCallback(() => {
    setAgentProfileModal(null);
    setAgentAvatarFileDraft(null);
    uploadedAgentPicture.current = null;
    setAgentHandleDraft("");
    setAgentNameDraft("");
    setAgentAvatarUrlDraft("");
    setAgentFaceDraft(null);
    setAgentDescriptionDraft("");
    setAgentBioDraft("");
    setAgentCredentialDraft(null);
    setAgentProviderDraft("openai");
    setAgentEngineDraft(null);
    setAgentEngineFields(null);
    setAgentModelDraft(null);
    setAgentReasoningDraft(undefined);
    setAgentBackupsDraft(null);
    setAgentCredentialDirty(false);
    setAgentModelDirty(false);
  }, []);

  const defaultCodexCredential = useMemo(() => {
    return codexCredentials.find((credential) => credential.isDefault) ?? null;
  }, [codexCredentials]);

  const defaultCredentialId = useMemo(() => {
    const preferred = defaultCodexCredential ?? codexCredentials[0] ?? null;
    return preferred ? preferred.id : null;
  }, [codexCredentials, defaultCodexCredential]);

  const aiModeSummary = useMemo(() => {
    if (!runtimeControllerEnabled || !user) {
      return null;
    }

    if (!credentialRequirements) {
      return {
        title: "Loading AI connections…",
        detail: "",
      };
    }

    if (credentialRequirements?.error) {
      return {
        title: "Could not check the default connection.",
        detail: formatAiModeErrorDetail(credentialRequirements.error),
      };
    }

    if (!credentialRequirements?.managedAi?.enabled && !defaultCodexCredential && codexCredentials.length > 0) {
      return {
        title: "Choose a default connection.",
        detail: "Set one of your saved accounts as default for new chats.",
      };
    }

    return null;
  }, [codexCredentials.length, credentialRequirements, defaultCodexCredential, user]);
  const managedAi = credentialRequirements?.managedAi;
  const managedAiEnabled = managedAi?.enabled === true && managedAiInSpace === true;
  const showManagedAi = Boolean(runtimeControllerEnabled && user &&
    credentialRequirements?.success && !credentialRequirements.error);
  const managedAiSelected = showManagedAi && managedAiEnabled &&
    !credentialRequirements?.hasDefaultCredential && !defaultCodexCredential;
  // Why Instafy AI can't run turns now, in plain words; null when it can.
  const managedAiUnavailable = describeManagedAiUnavailable(managedAi, {
    hasOwnDefault: Boolean(credentialRequirements?.hasDefaultCredential || defaultCodexCredential),
  });
  const canSwitchToManagedAi = showManagedAi && managedAiEnabled && Boolean(defaultCodexCredential) &&
    canChooseManagedAi(managedAi);
  const managedAiDetail = managedAiInSpace !== true
    ? projectAiNotice(managedAiInSpace) ?? "Checking this space’s AI settings…"
    : !managedAiEnabled
    ? "Unavailable on this server."
    : managedAi?.dailyPromptLimit && managedAi.dailyPromptLimit > 0
      ? typeof managedAi.remainingPrompts === "number"
        ? `${managedAi.remainingPrompts} of ${managedAi.dailyPromptLimit} prompts left today.`
        : `${managedAi.dailyPromptLimit} prompts available each day.`
      : "Uses your shared team balance.";

  const editingAgent = agents.find(agent => agent.id === agentProfileModal?.agentId);
  const proposedHandle = normalizeAgentHandle(agentHandleDraft);
  const handleError = agentProfileModal?.mode === "octo" || !agentHandleDraft.trim() ? undefined
    : isReservedBuiltInAgentHandle(agentHandleDraft) ? "This handle is reserved. Choose another, like @nova."
    : !proposedHandle ? "Start with a letter or number. Use up to 20 letters, numbers, hyphens or underscores."
    : agents.some((agent) => agent.id !== editingAgent?.id && agent.handle.toLowerCase() === proposedHandle)
      ? `You already use @${proposedHandle}. Choose another handle.`
      : undefined;
  const savedReasoning = normalizeReasoningEffort(editingAgent?.reasoningEffort);
  const chosenReasoning = agentReasoningDraft === undefined ? savedReasoning : agentReasoningDraft;
  const openCreateBotModal = useCallback((credentialId: string | null, returnConversationId?: string) => {
    const credential = credentialId ? credentialsById.get(credentialId) ?? null : null;
    const provider = credential ? resolveCredentialProviderId(credential) : "openai";
    setAgentProfileModal({ mode: "create", returnConversationId, reviewProjectId: returnConversationId ? activeProjectId : null });
    setAgentReasoningDraft(undefined);
    setAgentAvatarFileDraft(null);
    uploadedAgentPicture.current = null;
    setAgentHandleDraft("");
    setAgentNameDraft("");
    setAgentAvatarUrlDraft("");
    setAgentFaceDraft(defaultBotFace);
    setAgentDescriptionDraft("");
    setAgentBioDraft("");
    setAgentCredentialDraft(credentialId);
    setAgentProviderDraft(provider);
    setAgentEngineDraft(null);
    setAgentEngineFields(null);
    setAgentBackupsDraft(null);
    // Default follows the connection. Only an explicit pick is an agent model
    // pin, even when the connection defaults to a model offered in the picker.
    setAgentModelDraft(null);
    setAgentCredentialDirty(false);
    setAgentModelDirty(false);
  }, [activeProjectId, credentialsById, defaultBotFace]);

  const handleAgentCredentialChange = useCallback(
    (credentialId: string) => {
      if (credentialId !== agentCredentialDraft && chosenReasoning === "persistent") {
        setAgentReasoningDraft(null);
      }
      setAgentCredentialDraft(credentialId);
      setAgentCredentialDirty(true);
      const credential = credentialsById.get(credentialId) ?? null;
      const provider = credential ? resolveCredentialProviderId(credential) : "openai";
      if (provider !== agentProviderDraft) {
        setAgentModelDirty(true);
        setAgentModelDraft(null);
      }
      setAgentProviderDraft(provider);
    },
    [agentCredentialDraft, agentProviderDraft, chosenReasoning, credentialsById]
  );

  const openEditBotModal = useCallback((agent: ControllerAgentProfile, focusSignIn = false) => {
    setAgentCredentialDirty(false);
    setAgentModelDirty(false);
    setAgentProfileModal({ mode: "edit", agentId: agent.id, focusSignIn });
    setAgentReasoningDraft(undefined);
    setAgentAvatarFileDraft(null);
    uploadedAgentPicture.current = null;
    setAgentHandleDraft(`@${agent.handle}`);
    setAgentNameDraft(agent.displayName ?? "");
    setAgentAvatarUrlDraft(resolveAgentAvatarUrlDraftFromSeed(agent.avatarSeed));
    // A bot with a picture would get the default face back if it lost it.
    setAgentFaceDraft(savedAgentHatchling(agent) ?? defaultBotFace);
    setAgentDescriptionDraft(agent.description ?? "");
    setAgentBioDraft(agent.bio ?? "");
    const resolvedCredentialId = agent.credentialId ?? defaultCredentialId ?? null;
    setAgentCredentialDraft(resolvedCredentialId);
    const credential = resolvedCredentialId ? credentialsById.get(resolvedCredentialId) ?? null : null;
    const provider = credential ? resolveCredentialProviderId(credential) : normalizeAiProviderId(agent.provider);
    setAgentProviderDraft(provider);
    setAgentEngineDraft(agentAiEngineOf(agent.provider)?.id ?? null);
    setAgentEngineFields(null);
    setAgentBackupsDraft(null);
    setAgentModelDraft(normalizeAiModelId(provider, agent.model));
  }, [credentialsById, defaultBotFace, defaultCredentialId]);

  const openOctoProfileModal = useCallback((agent: ControllerAgentProfile, focusSignIn = false) => {
    setAgentCredentialDirty(false);
    setAgentModelDirty(false);
    setAgentProfileModal({ mode: "octo", agentId: agent.id, focusSignIn });
    setAgentReasoningDraft(undefined);
    setAgentAvatarFileDraft(null);
    uploadedAgentPicture.current = null;
    setAgentHandleDraft("@octo");
    setAgentNameDraft(agent.displayName ?? "Octo");
    setAgentAvatarUrlDraft(resolveAgentAvatarUrlDraftFromSeed(agent.avatarSeed));
    // Octo keeps its own tile: a picture or nothing, never a hatchling.
    setAgentFaceDraft(null);
    setAgentDescriptionDraft(agent.description ?? "");
    setAgentBioDraft(agent.bio ?? "");
    const resolvedCredentialId = agent.credentialId ?? defaultCredentialId ?? null;
    setAgentCredentialDraft(resolvedCredentialId);
    const credential = resolvedCredentialId ? credentialsById.get(resolvedCredentialId) ?? null : null;
    const provider = credential ? resolveCredentialProviderId(credential) : normalizeAiProviderId(agent.provider);
    setAgentProviderDraft(provider);
    setAgentEngineDraft(agentAiEngineOf(agent.provider)?.id ?? null);
    setAgentEngineFields(null);
    setAgentBackupsDraft(null);
    setAgentModelDraft(normalizeAiModelId(provider, agent.model));
  }, [credentialsById, defaultCredentialId]);

  const openPendingProfile = useCallback(() => {
    if (agentProfileModal) {
      return;
    }
    const pending = readPendingAgentProfileTarget();
    if (!pending) {
      return;
    }
    if ("create" in pending) {
      // Wait for the same default connection the New agent button would use.
      if (!credentialRequirements || loading || agentActionPendingId || !canManageAiConnections) return;
      clearPendingAgentProfileTarget();
      openCreateBotModal(defaultCredentialId, pending.returnConversationId);
      onOpenAgentProfile?.();
      return;
    }
    const agent = pending.handle === "octo" ? octoAgent
      : botAgents.find((candidate) => (candidate.handle ?? "").toLowerCase() === pending.handle);
    if (!agent) {
      return;
    }
    clearPendingAgentProfileTarget();
    if (pending.agentId && agent.id !== pending.agentId) return;
    if (pending.handle === "octo") openOctoProfileModal(agent, !!pending.agentId);
    else openEditBotModal(agent, !!pending.agentId);
    onOpenAgentProfile?.();
  }, [agentProfileModal, botAgents, octoAgent, onOpenAgentProfile, openEditBotModal, openOctoProfileModal,
    credentialRequirements, loading, agentActionPendingId, canManageAiConnections, defaultCredentialId, openCreateBotModal]);

  useEffect(() => {
    openPendingProfile();
    return subscribeAgentProfileTarget(openPendingProfile);
  }, [openPendingProfile]);

  // Resolve the primary sign-in as it will be saved. A default connection
  // displayed in the picker and an agent's backups never count as a pin.
  const savedAgentEngineId = agentAiEngineOf(editingAgent?.provider)?.id ?? null;
  // Engine sign-ins load independently of the profile draft. Re-read the
  // effective login when useAgentEditorEngineSignIns publishes its list.
  const agentOwnAi = agentProfileModal
    ? resolveAgentOwnAi({
        mode: agentProfileModal.mode,
        engine: turnEngineContributionOf(agentEngineDraft),
        agent: editingAgent ?? null,
        engineFields: agentEngineFields,
        engineChanged: agentEngineDraft !== savedAgentEngineId,
        credentialDraft: agentCredentialDraft,
        credentialDirty: agentCredentialDirty,
        hasConnections: codexCredentials.length > 0,
      })
    : null;
  const pinnedCredential = agentOwnAi?.signIn && "credentialId" in agentOwnAi.signIn
    ? credentialsById.get(agentOwnAi.signIn.credentialId)
    : null;
  const personalOpenAi = !agentEngineDraft && agentProviderDraft === "openai" && isPersonalOpenAiCredential(pinnedCredential);
  const inheritedCredential = !agentOwnAi && agentCredentialDraft ? credentialsById.get(agentCredentialDraft) : null;
  // An agent with no AI of its own runs on Instafy AI while that is the
  // person's default (agentRunsOnInstafyAi), whatever connection the picker
  // shows. The editor's header, hint and model all say so from this one flag.
  const followsInstafyAi = !agentOwnAi && !agentEngineDraft && managedAiSelected;
  const instafyAiLabel = managedAi?.label?.trim() || "Instafy AI";
  // The connection the picker then shows is one the agent could use, not one
  // it follows. The hint stays, since its button is the way to that
  // connection and to Backups.
  const followsInstafyAiHint = followsInstafyAi && inheritedCredential
    ? isPersonalOpenAiCredential(inheritedCredential)
      ? `Following ${instafyAiLabel}, your default. Use this connection to give this agent its own AI, add backups or choose ${PERSISTENT_MODEL_ID} explicitly for Persistent reasoning.`
      : `Following ${instafyAiLabel}, your default. Use this connection to give this agent its own AI and add backups.`
    : null;
  const pinnedModel = agentProfileModal?.mode === "create" || agentModelDirty ? agentModelDraft : editingAgent?.model ?? null;
  const agentReasoningOptions = reasoningOptions(personalOpenAi, pinnedModel);
  const agentReasoning = agentReasoningOptions.find(option => option.id === chosenReasoning)?.id ?? null;
  const agentReasoningChanged = agentReasoningDraft !== undefined && agentReasoning !== savedReasoning;

  const handleSaveAgentProfile = useCallback(async () => {
    if (!agentProfileModal) {
      return;
    }
    if (agentActionPendingId || agentSaveLock.current || !user) {
      return;
    }
    if (handleError) {
      showStatus(handleError, "error", 4500);
      return;
    }

    if (Array.from(agentBioDraft).length > PROFILE_BIO_MAX_LENGTH) {
      showStatus(`About must be ${PROFILE_BIO_MAX_LENGTH} characters or fewer.`, "error", 4500);
      return;
    }
    const trimmedBio = agentBioDraft.trim();
    const trimmedName = agentNameDraft.trim();
    const trimmedDescription = agentDescriptionDraft.trim();
    const rawAvatarUrl = agentAvatarUrlDraft.trim();
    const normalizedAvatarUrl = normalizeCustomAgentAvatarSrc(rawAvatarUrl);
    if (rawAvatarUrl.length > 0 && !normalizedAvatarUrl) {
      showStatus("Unable to use this picture. Choose another image.", "error", 4500);
      return;
    }

    const resolvePicture = async () => {
      if (!agentAvatarFileDraft) return normalizedAvatarUrl;
      const cached = uploadedAgentPicture.current;
      if (cached?.file === agentAvatarFileDraft && cached.ownerId === user.id) return cached.url;
      const url = await uploadIdentityImage("agents", user.id, agentAvatarFileDraft);
      uploadedAgentPicture.current = { file: agentAvatarFileDraft, ownerId: user.id, url };
      return url;
    };

    if (agentProfileModal.mode === "create") {
      // A turn engine as the agent's AI takes no connection (docs/Local-Engine-Turns.md 11.3).
      const engineId = agentEngineDraft;
      const credentialId = engineId ? "" : (agentCredentialDraft ?? "").trim();
      const handleDraftTrimmed = agentHandleDraft.trim();
      const handleNormalized =
        handleDraftTrimmed.length > 0 ? normalizeAgentHandle(handleDraftTrimmed) : null;
      if (handleDraftTrimmed.length > 0 && !handleNormalized) {
        showStatus("Bot handle must look like @bob (letters/numbers, up to 20 chars).", "error", 4500);
        return;
      }
      if (!credentialId && !handleNormalized) {
        showStatus("Choose a handle for this agent, such as @nova.", "error", 4500);
        return;
      }
      const handleForRequest = handleNormalized ?? undefined;

      agentSaveLock.current = true;
      setAgentActionPendingId(`create:${credentialId}`);
      try {
        const picture = await resolvePicture();
        if (!mounted.current) return;
        const avatarSeed = picture ?? (agentFaceDraft ? hatchlingSeed(agentFaceDraft) : undefined);
        const profile = {
          handle: handleForRequest,
          displayName: trimmedName.length > 0 ? trimmedName : undefined,
          avatarSeed,
          description: trimmedDescription.length > 0 ? trimmedDescription : undefined,
          bio: trimmedBio || undefined,
        };
        // Its backups after its first AI (docs/Local-Engine-Turns.md 11.20),
        // the whole list in order; none for Instafy AI or the default.
        const backupAis = backupsToSave(agentBackupsDraft ?? NO_BACKUPS, agentOwnAi);
        const backups = backupAis.length > 0 ? { backupAis } : {};
        const result = await createMyAgent(
          engineId
            ? { ...turnEngineAgentAiRequestFields(agentEngineFields), ...profile, provider: engineId, ...backups }
            : {
                ...profile,
                credentialId: credentialId || null,
                ...(!credentialId ? { provider: agentProviderDraft } : {}),
                model: agentModelDraft,
                ...(agentReasoning ? { reasoningEffort: agentReasoning } : {}),
                ...backups,
              },
        );
        if (!mounted.current) return;
        if (!result.success || !result.agent) {
          showStatus(describeAgentAiSaveRefusal(result) ?? result.error ?? "Unable to create bot.", "error", 4500);
          return;
        }
        if (agentProfileModal.reviewProjectId) {
          suggestCreatedReviewer(user.id, agentProfileModal.reviewProjectId, result.agent.id);
        }
        // A bot created without a handle is named after its connection and
        // seeded with its own id; the controller ignores avatarSeed there.
        // Save the picture or face the editor showed onto it.
        const faceResult = avatarSeed && result.agent.avatarSeed !== avatarSeed
          ? await updateMyAgent(result.agent.id, { avatarSeed })
          : null;
        if (!mounted.current) return;
        if (faceResult && !faceResult.success) {
          showStatus(`Agent created: @${result.agent.handle}, but its picture or face did not save.`, "error", 4500);
        } else {
          showStatus(`Agent created: @${result.agent.handle}`, "success", 3000);
        }
        closeAgentProfileModal();
        await loadCredentials({ silent: true });
        notifyAiConfigChanged("agent_created");
      } catch (error) {
        if (!mounted.current) return;
        const message = error instanceof Error ? error.message : String(error);
        showStatus(`Unable to create bot: ${message}`, "error", 4500);
      } finally {
        agentSaveLock.current = false;
        if (mounted.current) setAgentActionPendingId(null);
      }
      return;
    }

    const agentId = (agentProfileModal.agentId ?? "").trim();
    if (!agentId) {
      return;
    }
    const existingAgent = agents.find((candidate) => candidate.id === agentId) ?? null;
    const existingCustomAvatarUrl = normalizeCustomAgentAvatarSrc(existingAgent?.avatarSeed ?? null);

    const shouldUpdateHandle = agentProfileModal.mode === "edit";
    const normalizedHandle = shouldUpdateHandle ? normalizeAgentHandle(agentHandleDraft) : null;
    if (shouldUpdateHandle && !normalizedHandle) {
      showStatus("Bot handle must look like @bob (letters/numbers, up to 20 chars).", "error", 4500);
      return;
    }
    const handleForRequest = normalizedHandle ?? undefined;

    const credentialId = (agentCredentialDraft ?? "").trim();
    // The agent's AI (docs/Local-Engine-Turns.md 11.3): a turn engine by its
    // provider, a connection by its credential, or Instafy AI by none. Leaving
    // an engine always sends what replaces it, which the controller then
    // stores in the engine's place, also when the pickers show their defaults.
    const savedEngineId = agentAiEngineOf(existingAgent?.provider)?.id ?? null;
    const engineChanged = agentEngineDraft !== savedEngineId;
    const hasConnections = codexCredentials.length > 0;
    const credentialSelectionRequired =
      agentEngineDraft === null && hasConnections && (agentCredentialDirty || engineChanged);
    if (credentialSelectionRequired && !credentialId) {
      showStatus("Select a credential to power this agent.", "error", 4500);
      return;
    }
    const aiPatch =
      agentEngineDraft !== null
        ? {
            // The engine's own fields go with it, never in place of what the editor sends.
            ...turnEngineAgentAiRequestFields(agentEngineFields),
            ...(engineChanged ? { provider: agentEngineDraft } : {}),
          }
        : engineChanged
          ? hasConnections
            ? { credentialId, ...(agentModelDirty ? { model: agentModelDraft } : {}) }
            : { credentialId: null }
          : {
              // The picker displays effective defaults for inherited/unknown values.
              // Saving profile text must not turn those display defaults into pins.
              ...(agentCredentialDirty ? { credentialId: credentialId || null } : {}),
              ...(agentModelDirty ? { model: agentModelDraft } : {}),
            };
    // Its backups (docs/Local-Engine-Turns.md 11.20), the whole list in order,
    // only when they changed: none of the agent's own first AI, and nothing
    // for Instafy AI or the default, which the controller clears itself.
    const savedBackups = existingAgent?.backupAis ?? NO_BACKUPS;
    const backupAis = backupsToSave(agentBackupsDraft ?? savedBackups, agentOwnAi);
    const backupsPatch =
      agentOwnAi && !sameBackupList(backupAis, savedBackups) ? { backupAis } : {};

    agentSaveLock.current = true;
    setAgentActionPendingId(agentId);
    try {
      const picture = await resolvePicture();
      if (!mounted.current) return;
      // A bot without a picture wears the hatchling picked in the editor. It
      // is saved only when it differs from the face the bot wears now (none,
      // while the bot's face is a picture), so an existing bot keeps its seed
      // until then. Octo keeps its own tile: removing its picture resets its
      // seed to its id, as before.
      const existingFace = existingAgent ? savedAgentHatchling(existingAgent) : null;
      const nextFaceSeed = agentProfileModal.mode === "edit" && agentFaceDraft && agentFaceDraft !== existingFace
        ? hatchlingSeed(agentFaceDraft)
        : undefined;
      const removedPicture = rawAvatarUrl.length === 0 && Boolean(existingCustomAvatarUrl);
      const nextAvatarSeed = picture ?? nextFaceSeed ?? (removedPicture ? agentId : undefined);
      const result = await updateMyAgent(agentId, {
        handle: handleForRequest,
        displayName: trimmedName.length > 0 ? trimmedName : null,
        avatarSeed: nextAvatarSeed,
        description: trimmedDescription.length > 0 ? trimmedDescription : null,
        bio: trimmedBio || null,
        ...aiPatch,
        ...(agentReasoningChanged ? { reasoningEffort: agentReasoning } : {}),
        ...backupsPatch,
      });
      if (!mounted.current) return;
      if (!result.success || !result.agent) {
        showStatus(describeAgentAiSaveRefusal(result) ?? result.error ?? "Unable to update bot.", "error", 4500);
        return;
      }
      showStatus(`Updated @${result.agent.handle}.`, "success", 2500);
      closeAgentProfileModal();
      await loadCredentials({ silent: true });
      notifyAiConfigChanged("agent_updated");
    } catch (error) {
      if (!mounted.current) return;
      const message = error instanceof Error ? error.message : String(error);
      showStatus(`Unable to update bot: ${message}`, "error", 4500);
    } finally {
      agentSaveLock.current = false;
      if (mounted.current) setAgentActionPendingId(null);
    }
  }, [
    agentActionPendingId,
    agentAvatarUrlDraft,
    agentAvatarFileDraft,
    agentFaceDraft,
    user,
    agentCredentialDraft,
    agentCredentialDirty,
    agentEngineDraft,
    agentEngineFields,
    agentBackupsDraft,
    agentProviderDraft,
    codexCredentials.length,
    agents,
    agentDescriptionDraft,
    agentBioDraft,
    agentHandleDraft,
    handleError,
    agentModelDraft,
    agentModelDirty,
    agentReasoning,
    agentReasoningChanged,
    agentOwnAi,
    agentNameDraft,
    agentProfileModal,
    closeAgentProfileModal,
    loadCredentials,
    notifyAiConfigChanged,
    showStatus,
  ]);

  const handleDeleteAgent = useCallback(
    async (agent: ControllerAgentProfile) => {
      if (agentActionPendingId) {
        return;
      }
      if (typeof window !== "undefined") {
        const confirmed = window.confirm(`Delete @${agent.handle}? This will not revoke your credentials.`);
        if (!confirmed) {
          return;
        }
      }
      setAgentActionPendingId(agent.id);
      try {
        const result = await deleteMyAgent(agent.id);
        if (!result.success) {
          showStatus(result.error ?? "Unable to delete bot.", "error", 4500);
          return;
        }
        showStatus(`Deleted @${agent.handle}.`, "success", 2500);
        if (agentProfileModal?.agentId === agent.id) {
          closeAgentProfileModal();
        }
        await loadCredentials({ silent: true });
        notifyAiConfigChanged("agent_deleted");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        showStatus(`Unable to delete bot: ${message}`, "error", 4500);
      } finally {
        setAgentActionPendingId(null);
      }
    },
    [agentActionPendingId, agentProfileModal, closeAgentProfileModal, loadCredentials, notifyAiConfigChanged, showStatus]
  );

  const editingAgentFace = editingAgent ? savedAgentHatchling(editingAgent) : null;
  // The engine the agent being edited uses as its AI now, and the one chosen.
  const chosenAgentAiEngine = agentEngineDraft
    ? AGENT_AI_ENGINES.find((engine) => engine.id === agentEngineDraft) ?? null
    : null;
  // The agent's Backups (docs/Local-Engine-Turns.md 11.20): shown while its AI
  // after a save is one of the person's own sign-ins, and never that one.
  const savedAgentBackups =
    agentProfileModal?.mode === "create" ? NO_BACKUPS : editingAgent?.backupAis ?? NO_BACKUPS;
  const shownAgentBackups = backupsToSave(agentBackupsDraft ?? savedAgentBackups, agentOwnAi);
  const agentBackupsChanged = agentOwnAi !== null && !sameBackupList(shownAgentBackups, savedAgentBackups);
  const agentProfileDirty = agentProfileModal?.mode === "create" || Boolean(agentAvatarFileDraft) ||
    agentNameDraft.trim() !== (editingAgent?.displayName ?? (agentProfileModal?.mode === "octo" ? "Octo" : "")) ||
    agentAvatarUrlDraft.trim() !== resolveAgentAvatarUrlDraftFromSeed(editingAgent?.avatarSeed ?? "") ||
    (agentProfileModal?.mode === "edit" && editingAgentFace !== null && agentFaceDraft !== editingAgentFace) ||
    agentBioDraft.trim() !== (editingAgent?.bio ?? "") ||
    agentDescriptionDraft.trim() !== (editingAgent?.description ?? "") ||
    (agentProfileModal?.mode === "edit" && normalizeAgentHandle(agentHandleDraft) !== editingAgent?.handle) ||
    agentCredentialDirty || agentModelDirty || agentEngineDraft !== savedAgentEngineId || agentEngineFields !== null ||
    agentReasoningChanged || agentBackupsChanged;

  const agentEditorDirty = agentProfileModal?.mode === "create"
    ? Boolean(agentNameDraft || agentHandleDraft || agentAvatarUrlDraft || agentAvatarFileDraft ||
        agentBioDraft || agentDescriptionDraft || agentCredentialDirty || agentModelDirty || agentEngineDraft ||
        agentReasoningChanged || agentEngineFields || shownAgentBackups.length > 0) ||
      agentFaceDraft !== defaultBotFace
    : agentProfileDirty;
  const dismissAgentProfileModal = useStudioEditorDismissal({
    isOpen: Boolean(agentProfileModal),
    isDirty: agentEditorDirty,
    isPending: Boolean(agentActionPendingId),
    label: "agent editor",
    onDiscard: closeAgentProfileModal,
  });
  const guardAgentNavigation = useStudioGuardedNavigation();
  const cancelAgentProfile = () => {
    const origin = agentProfileModal?.returnConversationId;
    if (!origin || agentActionPendingId) return dismissAgentProfileModal();
    // Only an explicit dismissal returns to chat. Save, Connect and other
    // navigation use the same discard protection but have their own destination.
    guardAgentNavigation(() => {
      dismissAgentProfileModal();
      requestUrlPush();
      openConversationTab(origin);
      focusAgentConversationComposer(origin);
    });
  };

  const agentProfileModalMode: AgentProfileModalMode = agentProfileModal?.mode ?? "create";
  const creatingWithoutConnection = agentProfileModalMode === "create" && codexCredentials.length === 0;
  const agentProfileModalTitle =
    agentProfileModalMode === "create"
      ? "New agent"
      : agentProfileModalMode === "octo"
        ? "Edit @octo"
        : `Edit ${agentHandleDraft.trim() || "@bot"}`;
  const agentProfileModalSubtitle =
    agentProfileModalMode === "create"
      ? (() => {
          const credentialId = (agentCredentialDraft ?? "").trim();
          const credential = credentialId ? credentialsById.get(credentialId) ?? null : null;
          const label = chosenAgentAiEngine
            ? chosenAgentAiEngine.agentAi.label
            : credential ? resolveCredentialLabel(credential) : null;
          return label ? `Powered by ${label}.` : "Choose a name, handle and instructions.";
        })()
      : agentProfileModalMode === "octo"
        ? (() => {
            const credentialId = (agentCredentialDraft ?? "").trim();
            const credential = credentialId ? credentialsById.get(credentialId) ?? null : null;
            const label = chosenAgentAiEngine
              ? chosenAgentAiEngine.agentAi.label
              : credential ? followsInstafyAi ? instafyAiLabel : resolveCredentialLabel(credential) : null;
            return label
              ? `Powered by ${label}.`
              : "Your agent’s public profile and response preferences.";
          })()
        : undefined;

  const credentialsByProvider = useMemo(() => {
    const map = new Map<AiProviderId, ControllerCredentialListItem[]>();
    map.set("openai", []);
    map.set("deepseek", []);
    map.set("zai", []);
    map.set("gemini", []);
    for (const credential of codexCredentials) {
      const provider = resolveCredentialProviderId(credential);
      map.get(provider)?.push(credential);
    }
    return map;
  }, [codexCredentials]);

  const agentProviderOptions = useMemo(() => {
    return AI_PROVIDER_OPTIONS.map((option) => ({
      ...option,
      disabled: (credentialsByProvider.get(option.id)?.length ?? 0) === 0,
    }));
  }, [credentialsByProvider]);

  const agentCredentialOptions = useMemo(() => {
    const list = credentialsByProvider.get(agentProviderDraft) ?? [];
    if (!agentCredentialDraft) {
      return list;
    }
    if (list.some((credential) => credential.id === agentCredentialDraft)) {
      return list;
    }
    const selected = codexCredentials.find((credential) => credential.id === agentCredentialDraft) ?? null;
    return selected ? [selected, ...list] : list;
  }, [agentCredentialDraft, agentProviderDraft, codexCredentials, credentialsByProvider]);

  const agentModelOptions = modelOptionsForProvider(agentProviderDraft, personalOpenAi);
  const modelCredential = agentOwnAi ? pinnedCredential : defaultCodexCredential;
  const agentDefaultModel = modelCredential && !modelCredential.revokedAt
    ? modelCredential.defaultModel ?? agentModelOptions[0]?.id
    : null;
  const managedModelLabel = followsInstafyAi
    ? managedAi?.modelLabel ?? managedAi?.modelId ?? managedAi?.label
    : null;

  const handleAgentProviderChange = useCallback(
    (provider: AiProviderId) => {
      if (provider !== agentProviderDraft) {
        setAgentCredentialDirty(true);
        setAgentModelDirty(true);
        setAgentModelDraft(null);
      }
      setAgentProviderDraft(provider);
      setAgentCredentialDraft((prev) => {
        const list = credentialsByProvider.get(provider) ?? [];
        if (prev && list.some((credential) => credential.id === prev)) {
          return prev;
        }
        return list[0]?.id ?? null;
      });
    },
    [agentProviderDraft, credentialsByProvider]
  );

  // The turn engines the open space's runtime status says the editor may
  // offer this person (docs/Local-Engine-Turns.md 11.3), read each time the
  // editor opens: a person the controller's switch doesn't cover sees none.
  const agentEditorOpen = agentProfileModal !== null;
  const [agentRuntimeStatus, setAgentRuntimeStatus] = useState<FetchRuntimeStatusResult | null>(null);
  useEffect(() => {
    const projectId = activeProjectId?.trim() ?? "";
    setAgentRuntimeStatus(null);
    if (!agentEditorOpen || !projectId || AGENT_AI_ENGINES.length === 0 || !runtimeControllerEnabled) {
      return undefined;
    }
    let cancelled = false;
    void fetchTurnEngineRuntimeStatus({ projectId, quietOnAbort: true })
      .catch(() => null)
      .then((status) => {
        if (cancelled) {
          return;
        }
        setAgentRuntimeStatus(status);
      });
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, agentEditorOpen]);

  // The engines this editor shows: the offered ones, and the one the agent
  // already uses, so its AI always shows as what it is.
  const agentAiEngineChoices = useMemo(
    () =>
      AGENT_AI_ENGINES.filter(
        (engine) => (agentRuntimeStatus && engine.agentAi.offeredBy(agentRuntimeStatus)) ||
          engine.id === savedAgentEngineId || engine.id === agentEngineDraft,
      ),
    [agentRuntimeStatus, savedAgentEngineId, agentEngineDraft],
  );
  const hasAgentAiConnections = codexCredentials.length > 0;
  // Without an engine to offer, the AI choice is the connections' provider
  // alone, as it always was. With one, it sits beside them, and beside
  // Instafy AI for a person who has no connection to go back to.
  const agentAiOptions = useMemo(() => {
    if (agentAiEngineChoices.length === 0) {
      return creatingWithoutConnection ? [] : agentProviderOptions;
    }
    const withoutEngine = hasAgentAiConnections
      ? agentProviderOptions
      : [{
          id: INSTAFY_AI_CHOICE,
          label: managedAiEnabled ? managedAi?.label?.trim() || "Instafy AI" : "No AI selected",
          icon: <OctoMark className="h-4 w-4" />,
        }];
    return [
      ...withoutEngine,
      ...agentAiEngineChoices.map((engine) => ({
        id: engine.id,
        label: engine.agentAi.label,
        icon: engine.agentAi.icon,
      })),
    ];
  }, [
    agentAiEngineChoices,
    agentProviderOptions,
    creatingWithoutConnection,
    hasAgentAiConnections,
    managedAi?.label,
    managedAiEnabled,
  ]);
  const agentAiChoice = agentEngineDraft ??
    (agentAiEngineChoices.length > 0 && !hasAgentAiConnections ? INSTAFY_AI_CHOICE : agentProviderDraft);
  const handleAgentAiChange = useCallback(
    (choice: string) => {
      if (choice !== agentAiChoice) setAgentReasoningDraft(null);
      // Another AI starts without the fields an engine set.
      if (choice !== agentEngineDraft) {
        setAgentEngineFields(null);
      }
      if (AGENT_AI_ENGINES.some((engine) => engine.id === choice)) {
        setAgentEngineDraft(choice);
        return;
      }
      setAgentEngineDraft(null);
      if (choice !== INSTAFY_AI_CHOICE) {
        handleAgentProviderChange(normalizeAiProviderId(choice));
      } else {
        // Instafy AI is no sign-in of the person's: it has no backups (11.20).
        setAgentBackupsDraft(NO_BACKUPS);
      }
    },
    [agentAiChoice, agentEngineDraft, handleAgentProviderChange],
  );

  // The engines whose sign-ins Backups offers, those the editor offers as an
  // agent's AI (or the agent uses), and names, those and any a listed backup
  // is one of. No other engine is asked for its list.
  const backupEngines = useMemo(() => {
    const listedKeys = new Set(
      [...savedAgentBackups, ...(agentBackupsDraft ?? NO_BACKUPS)].map((entry) => signInKeyOf(entry).key),
    );
    return SIGN_IN_ENGINES.filter(
      (engine) =>
        agentAiEngineChoices.some((choice) => choice.id === engine.id) || listedKeys.has(engine.signIns?.refKey ?? ""),
    );
  }, [agentAiEngineChoices, agentBackupsDraft, savedAgentBackups]);
  const backupEngineSignIns = useAgentEditorEngineSignIns(backupEngines, agentEditorOpen);
  const agentBackupsField = agentOwnAi
    ? {
        rows: backupRows(shownAgentBackups, { credentialsById, engines: backupEngineSignIns }),
        choices: backupChoices({
          connections: codexCredentials,
          engines: backupEngineSignIns.filter((entry) =>
            agentAiEngineChoices.some((choice) => choice.id === entry.engine.id),
          ),
          ownAi: agentOwnAi,
          listed: shownAgentBackups,
        }),
        onChange: (next: AgentBackupAi[]) => setAgentBackupsDraft(next),
      }
    : null;

  // A connected account already gets an agent. Make it easy to give that
  // agent a new handle, or create a separate role on the very same account.
  const accountAgents = (label: string, linked: ControllerAgentProfile[], create: () => void) => {
    const link = (agent: ControllerAgentProfile) => (
      <button key={agent.id} type="button" className={`${PAGE_LINK_CLASS_NAME} min-h-6 break-all`}
        aria-label={`Edit @${agent.handle}`} disabled={!!agentActionPendingId}
        onClick={() => agent === octoAgent ? openOctoProfileModal(agent) : openEditBotModal(agent)}
        data-testid={`connection-edit-agent-${agent.id}`}>
        @{agent.handle}
      </button>
    );
    return (
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs">
        {linked.map(link)}
        <button type="button" disabled={!!agentActionPendingId}
          aria-label={`New agent using ${label}`} className={`${PAGE_LINK_CLASS_NAME} min-h-6`}
          data-testid="connection-new-agent" onClick={create}>
          New agent
        </button>
      </span>
    );
  };

  const handleConnectCredentialFromModal = useCallback(() => {
    const step =
      agentProviderDraft === "deepseek"
        ? "deepseek"
        : agentProviderDraft === "zai"
          ? "zai"
          : agentProviderDraft === "gemini"
            ? "gemini"
            : "codex";
    // The entire handoff waits for discard confirmation. Dismissal by itself
    // may defer, so opening setup immediately afterwards would lose the draft.
    guardAgentNavigation(() => {
      dismissAgentProfileModal();
      openConnectModalAtStep(step, { fromAgent: true });
    });
  }, [agentProviderDraft, dismissAgentProfileModal, guardAgentNavigation, openConnectModalAtStep]);

  return (
    <>
      <AgentProfileModal
        key={`${user?.id}:${agentProfileModal?.mode}:${agentProfileModal?.agentId ?? "new"}`}
        isOpen={Boolean(agentProfileModal)}
        mode={agentProfileModalMode}
        title={agentProfileModalTitle}
        subtitle={agentProfileModalSubtitle}
        pending={Boolean(agentActionPendingId)}
        credentialId={agentCredentialDraft}
        // A turn engine as the agent's AI takes no connection, model or
        // effort: it runs on the person's own defaults (11.3).
        credentials={chosenAgentAiEngine ? [] : agentCredentialOptions}
        credentialHint={followsInstafyAiHint ?? (inheritedCredential
          ? isPersonalOpenAiCredential(inheritedCredential)
            ? `Following your default connection. Pin it to add backups or choose ${PERSISTENT_MODEL_ID} explicitly for Persistent reasoning.`
            : "Following your default connection. Pin it to add backups."
          : undefined)}
        onCredentialChange={handleAgentCredentialChange}
        onConnectCredential={handleConnectCredentialFromModal}
        providerId={agentAiChoice}
        providerOptions={agentAiOptions}
        onProviderChange={handleAgentAiChange}
        aiNote={chosenAgentAiEngine ? (
          <>
            <Text as="p" variant="caption" tone="muted" data-testid="agent-profile-ai-description">
              {chosenAgentAiEngine.agentAi.description}
            </Text>
            {chosenAgentAiEngine.agentAi.Note ? (
              <chosenAgentAiEngine.agentAi.Note
                resolveControllerUrl={resolveTurnEngineControllerUrl}
                runtimeStatus={agentRuntimeStatus}
                signInId={agentOwnAi?.signIn
                  ? signInKeyOf(agentOwnAi.signIn).id
                  : backupEngineSignIns.some(({ engine, signIns }) => engine.id === chosenAgentAiEngine.id && signIns?.length === 0)
                    ? null
                    : undefined}
              />
            ) : null}
          </>
        ) : null}
        aiFields={chosenAgentAiEngine?.agentAi.Fields ? (
          <chosenAgentAiEngine.agentAi.Fields
            agent={editingAgent ?? null}
            focusSignIn={agentProfileModal?.focusSignIn}
            fields={agentEngineFields}
            onFieldsChange={setAgentEngineFields}
            disabled={Boolean(agentActionPendingId)}
            resolveControllerUrl={resolveTurnEngineControllerUrl}
          />
        ) : null}
        backups={agentBackupsField}
        modelId={agentModelDraft}
        defaultModel={agentDefaultModel}
        managedModelLabel={managedModelLabel}
        modelOptions={creatingWithoutConnection || chosenAgentAiEngine ? [] : agentModelOptions}
        connectionHint={creatingWithoutConnection && !chosenAgentAiEngine
          ? !credentialRequirements?.success
            ? "Uses your account's default AI when available. You can save this profile now."
            : managedAiSelected
            ? managedAi?.available
              ? `Uses ${managedAi?.label?.trim() || "Instafy AI"} by default.`
              : `Uses ${managedAi?.label?.trim() || "Instafy AI"} by default. ${managedAiUnavailable ?? "It is currently unavailable."}`
            : agentAiEngineChoices.length > 0
              ? `Choose ${agentAiEngineChoices.map((engine) => engine.agentAi.label).join(" or ")} below, or connect an account later.`
              : "No AI connection yet. You can save this profile now and connect AI before chatting."
          : undefined}
        onModelChange={(modelId) => {
          if (modelId !== pinnedModel && chosenReasoning === "persistent") setAgentReasoningDraft(null);
          setAgentModelDraft(modelId);
          setAgentModelDirty(true);
        }}
        reasoningEffort={agentReasoning}
        reasoningOptions={!creatingWithoutConnection && !chosenAgentAiEngine && agentProviderDraft === "openai"
          ? agentReasoningOptions : []}
        onReasoningChange={setAgentReasoningDraft}
        handle={agentHandleDraft}
        handleError={handleError}
        onHandleChange={setAgentHandleDraft}
        handleDisabled={agentProfileModalMode === "octo"}
        handleRequired={agentProfileModalMode === "edit" ||
          (agentProfileModalMode === "create" && (!agentCredentialDraft || chosenAgentAiEngine !== null))}
        handlePlaceholder={
          agentProfileModalMode === "create" && agentCredentialDraft && !chosenAgentAiEngine ? "@nova (optional)" : "@nova"
        }
        handleHelpText={
          agentProfileModalMode === "create"
            ? agentCredentialDraft && !chosenAgentAiEngine
              ? "Mention this handle in chat. Leave it empty to use the connection name."
              : "Required. Use this handle to mention your agent in chats."
            : agentProfileModalMode === "edit" ? "Change how you mention this agent in chat. Your connection keeps its name." : undefined
        }
        displayName={agentNameDraft}
        onDisplayNameChange={setAgentNameDraft}
        avatarImageUrl={agentAvatarUrlDraft}
        avatarFile={agentAvatarFileDraft}
        avatarSeed={editingAgent && normalizeCustomAgentAvatarSrc(editingAgent.avatarSeed) ? editingAgent.id : editingAgent?.avatarSeed}
        face={agentFaceDraft}
        onFaceChange={setAgentFaceDraft}
        onAvatarFileChange={(file) => { setAgentAvatarFileDraft(file); uploadedAgentPicture.current = null; }}
        dirty={agentProfileDirty}
        onAvatarImageUrlChange={setAgentAvatarUrlDraft}
        bio={agentBioDraft}
        onBioChange={setAgentBioDraft}
        description={agentDescriptionDraft}
        onDescriptionChange={setAgentDescriptionDraft}
        onClose={cancelAgentProfile}
        onSave={() => void handleSaveAgentProfile()}
        saveLabel={agentProfileModalMode === "create" ? "Create agent" : "Save profile"}
      />

      <div className="space-y-8" data-testid="credentials-settings-card">
        {section === "connections" ? (
        <StudioListSection
          title="AI connections"
          description={agents.some((agent) => agent.credentialId || agentAiEngineOf(agent.provider))
            ? "Select an @handle to edit it. Choose New agent to add another role on the same account."
            : "Agents can use separate accounts or share the same connection."}
          tone="activity"
          icon={<Cpu className="h-5 w-5" aria-hidden={true} />}
          actions={
            codexCredentials.length > 0 || showManagedAi ? (
              <SettingsAddButton
                onPress={openConnectModal}
                isDisabled={!canManageAiConnections || loading}
                data-testid="credentials-add-connection"
                ariaLabel="Add AI connection"
                title="Add AI connection"
              />
            ) : null
          }
        >
          <div className="min-w-0 space-y-3">
            {runtimeControllerEnabled && user && aiModeSummary ? (
              <div
                className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-1 text-sm"
                data-testid="credentials-ai-mode-summary"
              >
                <Text as="span" variant="bodyStrong" tone="primary">
                  {aiModeSummary.title}
                </Text>
                <Text variant="caption" tone="muted" className="min-w-0 max-w-3xl">
                  {aiModeSummary.detail}
                </Text>
              </div>
            ) : null}

            {!runtimeControllerEnabled ? (
              <div className="px-1" data-testid="credentials-empty">
                <Text as="div" variant="bodyStrong">
                  Runtime controller is not connected
                </Text>
                <Text as="div" variant="caption" tone="muted">
                  Connect the runtime controller to manage AI connections.
                </Text>
              </div>
            ) : !user ? (
              <div className="px-1">
                <Text as="div" variant="bodyStrong">
                  Sign in required
                </Text>
                <Text as="div" variant="caption" tone="muted">
                  Sign in to manage AI connections.
                </Text>
              </div>
            ) : null}

            {showManagedAi || codexCredentials.length > 0 ? (
              <ul className="space-y-2" data-testid="credentials-list-codex">
                {showManagedAi ? (
                  <li data-testid="credentials-connection-row-managed-ai">
                    <EntityRow
                      surface="outlined"
                      density="rich"
                      start={
                        <span className="flex h-9 w-9 items-center justify-center rounded-full bg-white/90 text-slate-900 ring-1 ring-black/5 dark:bg-slate-950/40 dark:text-slate-50 dark:ring-white/10" aria-hidden="true">
                          <OctoMark className="h-6 w-6" />
                        </span>
                      }
                      title={managedAi?.label?.trim() || "Instafy AI"}
                      subtitle={managedAiEnabled ? `Built in · ${managedAiDetail}` : managedAiDetail}
                      subtitleClassName="!whitespace-normal"
                      detail={managedAiEnabled && managedAiUnavailable ? (
                        <Text as="div" variant="caption" tone="muted" data-testid="credentials-managed-ai-unavailable">
                          {managedAiUnavailable}
                        </Text>
                      ) : null}
                      className="items-start"
                      startClassName="pt-0.5"
                      titleEnd={managedAiSelected ? <Badge size="xs" className="md:hidden">Default</Badge> : null}
                      end={!managedAiEnabled ? null : managedAiSelected ? <span className="hidden md:inline-flex"><Badge size="xs">Default</Badge></span> : (
                        <Button
                          onPress={() => void handleUseManagedAi()}
                          isPending={actionPendingId === "managed-ai"}
                          isDisabled={!canSwitchToManagedAi || Boolean(actionPendingId && actionPendingId !== "managed-ai") || loading}
                          variant="ghost"
                          size="xs"
                          radius="full"
                          aria-label="Make Instafy AI default"
                          data-testid="credentials-use-managed-ai"
                        >
                          Make default
                        </Button>
                      )}
                      endClassName="self-center"
                    />
                  </li>
                ) : null}
                {codexCredentials.map((credential) => {
                  const label = resolveCredentialLabel(credential);
                  const kindLabel = formatCredentialKind(credential);
                  const accountHint = resolveCredentialAccountHint(credential);
                  const metadata = credential.metadata as Record<string, unknown> | null | undefined;
                  const provider =
                    typeof metadata?.provider === "string" ? metadata.provider.trim().toLowerCase() : "";
                  const icon =
                    credential.kind === "codex_auth_json" ? (
                      <OpenAIIcon className="h-5 w-5" />
                    ) : provider === "deepseek" ? (
                      <DeepSeekIcon className="h-5 w-5" />
                    ) : provider === "zai" || provider === "z.ai" ? (
                      <ZaiIcon className="h-5 w-5" />
                    ) : provider === "gemini" ||
                      provider === "google" ||
                      provider === "google-ai" ||
                      provider === "google_gemini" ||
                      provider === "google-gemini" ? (
                      <GeminiIcon className="h-5 w-5" />
                    ) : (
                      <OpenAIIcon className="h-5 w-5" />
                    );
                  const iconTone =
                    credential.kind === "codex_auth_json"
                      ? "text-slate-900 dark:text-slate-50"
                      : provider === "deepseek"
                        ? "text-[#2563EB] dark:text-slate-50"
                        : provider === "zai" || provider === "z.ai"
                          ? "text-[#7C3AED] dark:text-slate-50"
                          : provider === "gemini" ||
                            provider === "google" ||
                            provider === "google-ai" ||
                            provider === "google_gemini" ||
                            provider === "google-gemini"
                            ? "text-[#0EA5E9] dark:text-slate-50"
                          : "text-slate-900 dark:text-slate-50";
                  const pending = actionPendingId === credential.id;
                  const testPending = credentialTestPendingId === credential.id;
                  const canReconnectAuthJson = canReconnectCredentialInPlace(credential);
                  const canReplace = canReplaceCredential(credential);
                  const testFeedbackEntry = credentialTestFeedback[credential.id] ?? null;
                  const testFeedbackState = testFeedbackEntry?.status ?? null;
                  const testFeedbackLabel = testFeedbackState
                    ? resolveCredentialTestStatusLabel(testFeedbackState)
                    : null;
                  const testFeedbackTone =
                    testFeedbackState === "ok"
                      ? "success"
                      : testFeedbackState === "needs_reconnect"
                        ? "warning"
                      : "danger";
                  const testFeedbackTitle =
                    testFeedbackState === "ok"
                      ? "Last test passed"
                      : testFeedbackState === "needs_reconnect"
                        ? testFeedbackEntry?.detail
                          ? `Credential needs reconnect: ${testFeedbackEntry.detail}`
                          : "Credential needs reconnect"
                      : testFeedbackEntry?.detail
                        ? `Last test failed: ${testFeedbackEntry.detail}`
                        : "Last test failed";
                  const replaceCredential = () => openConnectModalToReplace(
                    { id: credential.id, label: label || "this connection", savedLabel: credential.label },
                    connectStepForCredential(credential),
                  );
                  // Only a live saved connection: Instafy AI's row is drawn apart, and the
                  // controller refuses a revoked one.
                  const canRename = !credential.revokedAt;
                  const canSignInAgain = canSignInAgainWithDevice(credential);
                  const signInAgain = () => openConnectModalToReplace(
                    { id: credential.id, label: label || "this connection", savedLabel: credential.label },
                    "codex",
                  );
                  const renaming = credentialRename?.credentialId === credential.id ? credentialRename : null;
                  return (
                    <li key={credential.id} data-testid={`credentials-connection-row-${credential.id}`}>
                      <EntityRow
                        surface="outlined"
                        density="rich"
                        start={
                          <span
                            className={[
                              "flex h-9 w-9 items-center justify-center rounded-full ring-1 ring-black/5 dark:ring-white/10",
                              "bg-white/90 dark:bg-slate-950/40",
                              iconTone,
                            ].join(" ")}
                            aria-hidden="true"
                          >
                            {icon}
                          </span>
                        }
                        title={
                          renaming ? (
                            <CredentialNameField
                              name={label}
                              draft={renaming.draft}
                              error={renaming.error}
                              pending={renaming.pending}
                              onDraftChange={(draft) =>
                                setCredentialRename((current) =>
                                  current?.credentialId === credential.id ? { ...current, draft, error: null } : current,
                                )
                              }
                              onSave={() => void handleSaveRename()}
                              onCancel={() => closeRename(renaming)}
                              data-testid={`credentials-connection-name-field-${credential.id}`}
                            />
                          ) : (
                            label
                          )
                        }
                        // The field and its focus ring are not cut off like a long name.
                        titleClassName={renaming ? "!overflow-visible !whitespace-normal" : undefined}
                        titleEnd={
                          !renaming && credential.isDefault ? (
                            <Badge size="xs" className="md:hidden">
                              Default
                            </Badge>
                          ) : null
                        }
                        subtitle={
                          <>
                            {kindLabel}
                            {accountHint ? <> · <span className="whitespace-nowrap">{accountHint}</span></> : ""}
                            {credential.kind === "codex_auth_json" ? (
                              <ConnectionUsage label={label} usage={credential.subscriptionUsage} />
                            ) : null}
                            {!renaming ? accountAgents(
                              label, agents.filter((agent) => agent.credentialId === credential.id),
                              () => openCreateBotModal(credential.id),
                            ) : null}
                          </>
                        }
                        subtitleClassName="!whitespace-normal"
                        detail={
                          testPending ? (
                            <LoadingStatus size="xs">Testing…</LoadingStatus>
                          ) : testFeedbackLabel ? (
                            <div
                              className="min-w-0"
                              role="status"
                              aria-live="polite"
                              aria-atomic="true"
                              title={testFeedbackTitle}
                              data-testid={`credentials-connection-test-result-${credential.id}`}
                            >
                              <Text
                                as="span"
                                variant="caption"
                                tone={testFeedbackTone}
                                className="inline-flex items-center gap-1"
                              >
                                <CredentialTestStatusIcon status={testFeedbackState ?? "fail"} />
                                <span>{testFeedbackLabel}</span>
                              </Text>
                              {testFeedbackEntry?.status !== "ok" && testFeedbackEntry?.detail ? (
                                <Text as="span" variant="caption" tone={testFeedbackTone} className="mt-0.5 block break-words">
                                  {testFeedbackEntry.detail}
                                </Text>
                              ) : null}
                            </div>
                          ) : null
                        }
                        className="items-start"
                        startClassName="pt-0.5"
                        detailClassName="min-w-0"
                        end={renaming ? null : (
                          <div className="flex items-center gap-2">
                            <div className="hidden md:flex items-center gap-2">
                              {credential.isDefault ? (
                                <Badge size="xs">Default</Badge>
                              ) : (
                                <Button
                                  onPress={() => void handleMakeDefault(credential.id)}
                                  isDisabled={pending || testPending}
                                  variant="ghost"
                                  size="xs"
                                  radius="full"
                                  data-testid={`credentials-connection-default-${credential.id}`}
                                >
                                  Make default
                                </Button>
                              )}

                              <Button
                                onPress={() => void handleTestCredential(credential.id)}
                                isDisabled={pending}
                                isPending={testPending}
                                variant="ghost"
                                size="xs"
                                radius="full"
                                data-testid={`credentials-connection-test-${credential.id}`}
                              >
                                Test
                              </Button>

                              {canReplace ? (
                                <Button
                                  onPress={replaceCredential}
                                  isDisabled={pending || testPending}
                                  variant={testFeedbackState === "needs_reconnect" ? "outline" : "ghost"}
                                  tone={testFeedbackState === "needs_reconnect" ? "accent" : "neutral"}
                                  elevation="none"
                                  size="xs"
                                  radius="full"
                                  data-testid={`credentials-connection-replace-${credential.id}`}
                                >
                                  Replace
                                </Button>
                              ) : null}
                              {canSignInAgain ? (
                                <Button
                                  onPress={signInAgain}
                                  isDisabled={pending || testPending}
                                  variant={testFeedbackState === "needs_reconnect" ? "outline" : "ghost"}
                                  tone={testFeedbackState === "needs_reconnect" ? "accent" : "neutral"}
                                  elevation="none"
                                  size="xs"
                                  radius="full"
                                  data-testid={`credentials-connection-sign-in-again-${credential.id}`}
                                >
                                  Sign in again
                                </Button>
                              ) : null}
                              {canReconnectAuthJson ? (
                                <Button
                                  onPress={() => handleTriggerReconnectCredential(credential.id)}
                                  isDisabled={pending || testPending}
                                  variant={testFeedbackState === "needs_reconnect" ? "outline" : "ghost"}
                                  tone={testFeedbackState === "needs_reconnect" ? "accent" : "neutral"}
                                  elevation="none"
                                  size="xs"
                                  radius="full"
                                  data-testid={`credentials-connection-reconnect-${credential.id}`}
                                >
                                  {pending ? <Spinner aria-hidden="true" size="xs" tone="primary" /> : null}
                                  {pending ? "Reconnecting…" : "Reconnect"}
                                </Button>
                              ) : null}

                              {canRename ? (
                                <IconButton
                                  onPress={() => beginRename(credential.id, "button")}
                                  isDisabled={pending || testPending}
                                  variant="ghost"
                                  radius="full"
                                  size="xs"
                                  aria-label={`Rename ${label}`}
                                  data-testid={`credentials-connection-rename-${credential.id}`}
                                >
                                  <EditPencil className="h-4 w-4" aria-hidden="true" />
                                </IconButton>
                              ) : null}

                              <IconButton
                                onPress={() => void handleRevoke(credential.id)}
                                isDisabled={pending || testPending}
                                variant="ghost"
                                radius="full"
                                size="xs"
                                aria-label={`Remove ${label}`}
                                data-testid={`credentials-connection-remove-${credential.id}`}
                              >
                                <Trash className="h-4 w-4" aria-hidden="true" />
                              </IconButton>
                            </div>

                            <div className="md:hidden">
                              <MenuTrigger
                                isOpen={mobileCredentialMenuId === credential.id}
                                onOpenChange={(open) => {
                                  if (!open) {
                                    setMobileCredentialMenuId((current) =>
                                      current === credential.id ? null : current,
                                    );
                                    return;
                                  }
                                  setMobileCredentialMenuId(credential.id);
                                }}
                              >
                                <IconButton
                                  variant="ghost"
                                  radius="full"
                                  size="xs"
                                  aria-label={`Manage ${label}`}
                                  isDisabled={pending}
                                  data-testid={`credentials-connection-menu-${credential.id}`}
                                >
                                  <MoreHoriz className="h-4 w-4" aria-hidden="true" />
                                </IconButton>
                                <StudioPopover placement="left top" layout="menu" className="w-56">
                                  <StudioMenu
                                    aria-label="Connection actions"
                                    onAction={(key) => {
                                      const action = String(key);
                                      if (action === "default") {
                                        void handleMakeDefault(credential.id);
                                      } else if (action === "test") {
                                        void handleTestCredential(credential.id);
                                      } else if (action === "rename") {
                                        beginRename(credential.id, "menu");
                                      } else if (action === "sign-in-again") {
                                        signInAgain();
                                      } else if (action === "reconnect") {
                                        handleTriggerReconnectCredential(credential.id);
                                      } else if (action === "replace") {
                                        replaceCredential();
                                      } else if (action === "remove") {
                                        void handleRevoke(credential.id);
                                      }
                                      setMobileCredentialMenuId(null);
                                    }}
                                  >
                                    {!credential.isDefault ? (
                                      <StudioMenuItem id="default" isDisabled={testPending}>
                                        <MenuItemContent>Make default</MenuItemContent>
                                      </StudioMenuItem>
                                    ) : null}
                                    <StudioMenuItem id="test" isDisabled={testPending}>
                                      <MenuItemContent>Test</MenuItemContent>
                                    </StudioMenuItem>
                                    {canRename ? (
                                      <StudioMenuItem id="rename" isDisabled={testPending}>
                                        <MenuItemContent start={<EditPencil aria-hidden="true" />}>
                                          Rename…
                                        </MenuItemContent>
                                      </StudioMenuItem>
                                    ) : null}
                                    {canSignInAgain ? (
                                      <StudioMenuItem id="sign-in-again" isDisabled={testPending}>
                                        <MenuItemContent>Sign in again…</MenuItemContent>
                                      </StudioMenuItem>
                                    ) : null}
                                    {canReplace ? (
                                      <StudioMenuItem id="replace" isDisabled={testPending}>
                                        <MenuItemContent>Replace…</MenuItemContent>
                                      </StudioMenuItem>
                                    ) : null}
                                    {canReconnectAuthJson ? (
                                      <StudioMenuItem id="reconnect" isDisabled={testPending}>
                                        <MenuItemContent start={<Upload aria-hidden="true" />}>
                                          Reconnect auth.json…
                                        </MenuItemContent>
                                      </StudioMenuItem>
                                    ) : null}
                                    <StudioMenuSeparator />
                                    <StudioMenuItem id="remove" isDisabled={testPending}>
                                      <MenuItemContent
                                        start={<Trash aria-hidden="true" />}
                                        textClassName={textTones.danger}
                                      >
                                        Remove…
                                      </MenuItemContent>
                                    </StudioMenuItem>
                                  </StudioMenu>
                                </StudioPopover>
                              </MenuTrigger>
                            </div>
                          </div>
                        )}
                        endClassName="self-center"
                      />
                    </li>
                  );
                })}
              </ul>
          ) : null}
            {runtimeControllerEnabled && user
              ? APPLICATION_FRONTEND_FEATURES.turnEngines.map((engine) =>
                  engine.YourAiRow ? (
                    <engine.YourAiRow
                      key={engine.id}
                      fetchRuntimeStatus={fetchTurnEngineRuntimeStatus}
                      resolveControllerUrl={resolveTurnEngineControllerUrl}
                      onSignInsChanged={() => {
                        if (!mounted.current) return;
                        void loadCredentials({ silent: true });
                        notifyAiConfigChanged("agent_sign_ins_changed");
                      }}
                      renderLoginAgents={(login, fields) => accountAgents(
                        login.label,
                        agents.filter((agent) => agent.provider === engine.id &&
                          engine.signIns?.firstForAgent?.({ agent, fields: null }) === login.id),
                        () => {
                          openCreateBotModal(null);
                          setAgentEngineDraft(engine.id);
                          setAgentEngineFields(fields);
                        },
                      )}
                    />
                  ) : null,
                )
              : null}
            {runtimeControllerEnabled && user ? (
              <section className="pt-4 space-y-3" aria-labelledby="credentials-connect-account-title">
                <details
                  open={codexCredentials.length === 0}
                  className="space-y-2"
                  data-testid="credentials-connect-accounts"
                >
                  <summary className="w-fit cursor-pointer rounded-lg px-1 py-1 text-sm font-medium" id="credentials-connect-account-title">
                    {codexCredentials.length > 0 ? "Connect another account" : "Connect an account"}
                  </summary>
                  <CredentialsConnectionChoices
                    canUseDesktopConnect={connectModalProps.canUseDesktopConnect}
                    desktopCodexAuthJsonStatus={connectModalProps.desktopCodexAuthJsonStatus}
                    isDisabled={!canManageAiConnections || loading || credentialRequirements === null}
                    onChoose={(step) => openConnectModalAtStep(step, { returnOnBack: true })}
                    testIdPrefix="credentials-provider-choice"
                  />
                </details>
                {/* After the providers, so it never reads as one of them. Not
                    "other services": an AI not listed here would not answer from Secrets. */}
                <Text as="p" variant="caption" tone="muted" className="px-1" data-testid="credentials-secrets-pointer">
                  Keys and tokens your agents' commands need, like <span className="font-mono">GITHUB_TOKEN</span>,
                  go in{" "}
                  <button type="button" className={PAGE_LINK_CLASS_NAME} onClick={openSecrets}
                    data-testid="credentials-secrets-pointer-link">
                    Secrets
                  </button>.
                </Text>
              </section>
            ) : null}
          </div>
        </StudioListSection>
        ) : null}

        {section === "agents" ? (
        <StudioListSection
          title="Agents"
          description="Use @handles in chat. Agents can share a connection and have different instructions."
          tone="suggestion"
          icon={<Brain className="h-5 w-5" aria-hidden={true} />}
          actions={
            <SettingsAddButton
              onPress={() => openCreateBotModal(defaultCredentialId)}
              isDisabled={!canManageAiConnections || loading || Boolean(agentActionPendingId)}
              ariaLabel="New agent"
              title="New agent"
              data-testid="bots-create"
            />
          }
        >
          {octoAgent || botAgents.length > 0 ? (
              <ul className="space-y-2" data-testid="bots-list">
                {octoAgent ? (
                  <li>
                    <EntityRow
                      surface="outlined"
                      title="@octo"
                      subtitle={
                        <>
                          {octoAgent.displayName ? octoAgent.displayName : "Octo"}
                          {octoListedAiLabel ? <> · {octoListedAiLabel}</> : null}
                          {octoBackupsLabel ? <> · {octoBackupsLabel}</> : null}
                        </>
                      }
                      start={<AgentAvatar agent={octoAgent} />}
                      density="compact"
                      isDisabled={agentActionPendingId === octoAgent.id}
                      className="items-start"
                      startClassName="pt-0.5"
                      end={
                        <IconButton
                          onPress={() => openOctoProfileModal(octoAgent)}
                          isDisabled={agentActionPendingId === octoAgent.id}
                          variant="ghost"
                          size="xs"
                          radius="full"
                          aria-label="Edit @octo"
                          data-testid="bots-octo-edit"
                        >
                          <EditPencil className="h-4 w-4" aria-hidden="true" />
                        </IconButton>
                      }
                      endClassName="self-center"
                    />
                  </li>
                ) : null}

                {botAgents.map((agent) => {
                  const connectedCredential = agent.credentialId ? credentialsById.get(agent.credentialId) : null;
                  // Its AI: an engine such as Claude Code by name (11.3), else the connection it pins.
                  const connectedLabel =
                    agentAiEngineLabel(agent) ??
                    (connectedCredential ? resolveCredentialLabel(connectedCredential) : null);
                  // Then how many backups it lists after it (11.20): "Reviewer · ChatGPT · 2 backups".
                  const backupsLabel = backupCountLabel(agent.backupAis);
                  const pending = agentActionPendingId === agent.id;
                  return (
                    <li key={agent.id}>
                      <EntityRow
                        surface="outlined"
                        title={`@${agent.handle}`}
                        subtitle={
                          <>
                            {agent.displayName ? agent.displayName : "Bot"}
                            {connectedLabel ? <> · {connectedLabel}</> : null}
                            {backupsLabel ? <> · {backupsLabel}</> : null}
                          </>
                        }
                        start={<AgentAvatar agent={agent} />}
                        density="compact"
                        isDisabled={pending}
                        className="items-start"
                        startClassName="pt-0.5"
                        end={
                          <div className="flex flex-none items-center gap-1">
                            <div className="hidden md:flex items-center gap-1">
                              <IconButton
                                onPress={() => openEditBotModal(agent)}
                                isDisabled={pending}
                                variant="ghost"
                                radius="full"
                                size="xs"
                                aria-label={`Edit @${agent.handle}`}
                                data-testid={`bots-edit-${agent.id}`}
                              >
                                <EditPencil className="h-4 w-4" aria-hidden="true" />
                              </IconButton>
                              <IconButton
                                onPress={() => void handleDeleteAgent(agent)}
                                isDisabled={pending}
                                variant="ghost"
                                radius="full"
                                size="xs"
                                aria-label={`Delete @${agent.handle}`}
                                data-testid={`bots-delete-${agent.id}`}
                              >
                                <Trash className="h-4 w-4" aria-hidden="true" />
                              </IconButton>
                            </div>

                            <div className="md:hidden">
                              <MenuTrigger>
                                <IconButton
                                  variant="ghost"
                                  radius="full"
                                  size="xs"
                                  aria-label={`Manage @${agent.handle}`}
                                  isDisabled={pending}
                                >
                                  <MoreHoriz className="h-4 w-4" aria-hidden="true" />
                                </IconButton>
                                <StudioPopover placement="left top" layout="menu" className="w-56">
                                  <StudioMenu
                                    aria-label="Bot actions"
                                    onAction={(key) => {
                                      const action = String(key);
                                      if (action === "edit") {
                                        openEditBotModal(agent);
                                      } else if (action === "delete") {
                                        void handleDeleteAgent(agent);
                                      }
                                    }}
                                  >
                                    <StudioMenuItem id="edit">
                                      <MenuItemContent>Edit</MenuItemContent>
                                    </StudioMenuItem>
                                    <StudioMenuSeparator />
                                    <StudioMenuItem id="delete">
                                      <MenuItemContent
                                        start={<Trash aria-hidden="true" />}
                                        textClassName={textTones.danger}
                                      >
                                        Delete…
                                      </MenuItemContent>
                                    </StudioMenuItem>
                                  </StudioMenu>
                                </StudioPopover>
                              </MenuTrigger>
                            </div>
                          </div>
                        }
                        endClassName="self-center"
                      />
                    </li>
                  );
                })}
              </ul>
          ) : runtimeControllerEnabled && user ? (
            <StudioListSurface>
              <StudioListRow separated={false}>
                <EntityRow
                  surface="plain"
                  density="compact"
                  className={AI_MANAGER_ROW_CLASS_NAME}
                  start={
                    <span className={AI_MANAGER_ICON_CLASS_NAME} aria-hidden={true}>
                      <Brain className="h-5 w-5" />
                    </span>
                  }
                  startClassName="self-center"
                  title="No agents yet"
                  subtitle="Create an agent with its own profile and instructions."
                  endClassName="self-center"
                />
              </StudioListRow>
            </StudioListSurface>
          ) : null}
        </StudioListSection>
        ) : null}
      </div>

      <input
        ref={reconnectFileInputRef}
        type="file"
        accept="application/json,.json"
        className="hidden"
        data-testid="credentials-reconnect-auth-json-input"
        onChange={handleReconnectCredentialFile}
      />
      <CredentialsConnectModal {...connectModalProps}
        hasCodexLogin={codexCredentials.some((credential) => credential.kind === "codex_auth_json")} />
    </>
  );
}
