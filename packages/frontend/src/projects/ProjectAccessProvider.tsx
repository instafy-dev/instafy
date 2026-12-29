import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  UNSAFE_DataRouterContext,
  useLocation,
  useNavigate,
  type Location,
  type NavigateFunction,
} from "react-router-dom";
import { hasSupabaseConfig } from "../lib/supabaseClient";
import { getStudioVisitKey } from "../navigation/studioVisit";
import { controllerClient } from "../sdk/instafy";
import { StudioEntryFrame } from "../components/StudioEntryFrame";
import { getLastProjectStorageKey, useWorkspaceStore } from "../store";
import { isUUID } from "../utils/uuid";
import { resolveSpaceIndependentPanel } from "../screens/studio/teamNavigation";
import { POLLING_WAKE_MIN_GAP_MS, startGatedInterval, type GatedInterval } from "../runtime/pollingGate";
import { canUseLegacyProjectHint } from "./projectStorage";
import { listLegacyControllerProjects } from "./listLegacyControllerProjects";
import { useProjectState } from "./ProjectStateProvider";
import { useAuth } from "../providers/AuthProvider";
import { clearProjectState } from "../workspace/projectClear";
import { getOrgDisplayName } from "../org/orgNaming";
import {
  clearPendingProjectSwitch,
  readPendingProjectSwitch,
} from "../screens/pendingProjectSwitch";
import {
  clearProjectAutoCreateSuppression,
  isProjectAutoCreateSuppressed,
} from "./projectAutoCreate";
import { recordProjectOpened } from "./projectRecency";
import {
  ownerProjectCapabilities,
  resolveChatAttachmentsMode,
  resolveProjectCapabilities,
  type ChatAttachmentsMode,
  type EffectiveProjectRole,
  type ProjectCapabilities,
} from "./projectCapabilities";
import {
  PROJECT_ACCESS_REFRESH_EVENT,
  type ProjectAccessRefreshEventDetail,
} from "./projectAccessEvents";
import { isProjectDeletedHere } from "./projectDeletion";
import {
  CONTROLLER_PROJECT_NOT_FOUND_EVENT,
  type ControllerProjectNotFoundDetail,
} from "../services/runtimeController/projectNotFound";

export { PROJECT_ACCESS_REFRESH_EVENT } from "./projectAccessEvents";

const LEGACY_LAST_PROJECT_KEY = "instafy.lastProjectId";

function projectIdFromSearch(search: string): string | null {
  const raw = new URLSearchParams(search).get("projectId")?.trim() ?? "";
  return isUUID(raw) ? raw : null;
}

function readUrlProjectId(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return projectIdFromSearch(window.location.search);
  } catch {
    return null;
  }
}

const PROJECT_SUMMARY_RETRY_BACKOFF_MS = 5_000;
// The space's event stream announces access and name changes
// (project.access_changed) and a reconnect re-checks, so this is a fallback:
// once a minute while the user is active, every 6 min once idle, never while
// hidden, and on a return only when the last check is 30 s old or more.
export const PROJECT_CAPABILITY_REFRESH_INTERVAL_MS = 60_000;

type ProjectDiscoveryError = "error" | "unsupported";

export interface ProjectAccessContextValue {
  projectInitialized: boolean;
  projectAccessPending: boolean;
  projectAccessBlocked: boolean;
  /**
   * The blocked space the URL names is known to have been deleted, rather
   * than merely not found: the controller said so, or this tab deleted it.
   */
  projectAccessDeleted: boolean;
  projectAccessUnavailable: boolean;
  /** The active space was confirmed, even if an older server omitted write capabilities. */
  projectAccessConfirmed: boolean;
  /** No space could be chosen. Retry discovery without creating a new space. */
  projectDiscoveryError: ProjectDiscoveryError | null;
  /** Discovery confirmed there were no spaces and creating the first failed. */
  projectProvisionFailed: boolean;
  retryProjectBootstrap: () => void;
  projectCapabilitiesResolved: boolean;
  effectiveProjectRole: EffectiveProjectRole | null;
  canWriteProject: boolean;
  canShareProject: boolean;
  canManageProject: boolean;
  canManageConnections: boolean;
  /**
   * `none` when this server cannot store chat attachments (no Supabase
   * Storage), null while unknown. Clients turn uploads off only for `none`.
   */
  chatAttachments: ChatAttachmentsMode | null;
}

const ProjectAccessContext = createContext<ProjectAccessContextValue | null>(null);

// A device that remembers nothing can belong to a returning user. Only a
// successful account-wide lookup can tell us to create a first space.
async function findExistingProject(
  signal: AbortSignal,
  exclude: string | null = null,
): Promise<{ status: "success"; projectId: string | null } | { status: ProjectDiscoveryError }> {
  try {
    const result = await controllerClient.projects.listResult({ signal });
    signal.throwIfAborted();
    if (result.status === "error") return result;
    const projects = result.status === "unsupported" ? await listLegacyControllerProjects(signal) : result.projects;
    // The last space worked in, when the list says which that is; the
    // controller orders by it too, so a list without the field falls back
    // to its order.
    const live = projects.filter((project) => project.projectType !== "sandbox" && project.status !== "archived");
    const candidates = live
      .filter((project) => isUUID(project.projectId) && project.projectId !== exclude)
      .sort((a, b) => activityTime(b.lastActivityAt) - activityTime(a.lastActivityAt));
    if (candidates.length) return { status: "success", projectId: candidates[0].projectId };
    if (result.status === "unsupported") return result;
    // A nonempty directory with only invalid or just-denied candidate IDs
    // may be stale. Let the person retry before writing anything.
    if (live.length) return { status: "error" };
    return { status: "success", projectId: null };
  } catch {
    return { status: "error" };
  }
}

function activityTime(value: string | null | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function readStoredProjectId(scope: string, projects: Readonly<Record<string, unknown>>): string | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return null;
    }
    const stored = window.localStorage.getItem(getLastProjectStorageKey(scope));
    if (stored && isUUID(stored)) return stored;
    // Older versions stored a bare UUID. Only the current account's own
    // snapshot can vouch for it, even when AuthProvider switched scope first.
    if (!canUseLegacyProjectHint(scope)) return null;
    const legacy = window.localStorage.getItem(LEGACY_LAST_PROJECT_KEY);
    return legacy && isUUID(legacy) && Object.hasOwn(projects, legacy) ? legacy : null;
  } catch {
    return null;
  }
}

function writeStoredProjectId(workspaceScope: string, projectId: string | null) {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return;
    }
    const key = getLastProjectStorageKey(workspaceScope);
    if (projectId && isUUID(projectId)) {
      window.localStorage.setItem(key, projectId);
    } else {
      window.localStorage.removeItem(key);
    }
    if (canUseLegacyProjectHint(workspaceScope)) window.localStorage.removeItem(LEGACY_LAST_PROJECT_KEY);
  } catch {
    // ignore storage failures
  }
}

/**
 * Says that no space is open to the runtime, chat and tab readers that use
 * these window values while the store has none open. Left naming a blocked
 * space, they kept reading it behind its notice.
 */
function publishNoActiveProject() {
  if (typeof window === "undefined") {
    return;
  }
  const runtimeWindow = window as typeof window & {
    __INSTAFY_ACTIVE_PROJECT_ID__?: string | null;
    __INSTAFY_PROJECT_INITIALIZED__?: boolean;
  };
  runtimeWindow.__INSTAFY_ACTIVE_PROJECT_ID__ = null;
  runtimeWindow.__INSTAFY_PROJECT_INITIALIZED__ = true;
}

/**
 * Names the resolved space in the URL and reports whether that changed it.
 * The write goes through the router, not window.history: the studio's URL
 * writer and the chat's scroll restore read the routed location and hold
 * still while it disagrees with the address bar, which left the chat at its
 * oldest message after sign-in until the first click that navigated.
 *
 * `location` is the router's live entry, which can be ahead of the rendered
 * one: navigate() and Back move the router at once but reach React in a
 * transition. A navigation that has left this page, or that names another
 * space, is newer than this lookup, so it keeps the URL; a new space gets a
 * lookup of its own once it renders.
 */
function syncProjectIdQueryParam(
  navigate: NavigateFunction,
  location: Location,
  renderedPathname: string,
  projectId: string | null | undefined,
  options?: { clearConversation?: boolean }
): boolean {
  if (!projectId || !isUUID(projectId) || location.pathname !== renderedPathname) {
    return false;
  }
  const params = new URLSearchParams(location.search);
  const namedProjectId = params.get("projectId")?.trim() ?? "";
  if (namedProjectId !== projectId && isUUID(namedProjectId)) {
    return false;
  }
  let changed = false;
  if (params.get("projectId") !== projectId) {
    params.set("projectId", projectId);
    changed = true;
  }
  if (options?.clearConversation) {
    if (params.has("conversationId")) {
      params.delete("conversationId");
      changed = true;
    }
    if (params.has("conversationControllerId")) {
      params.delete("conversationControllerId");
      changed = true;
    }
    if (!resolveSpaceIndependentPanel(location.search) && params.has("panel")) {
      params.delete("panel");
      changed = true;
    }
  }
  if (!changed) {
    return false;
  }
  const search = params.toString();
  // A canonical replacement keeps the visit it belongs to, as the studio's
  // other URL replacements do, so chat scroll history still recognises it.
  const state = location.state && typeof location.state === "object" && !Array.isArray(location.state)
    ? location.state : {};
  void navigate(
    { pathname: location.pathname, search: search ? `?${search}` : "", hash: location.hash },
    { replace: true, state: { ...state, instafyVisitKey: getStudioVisitKey(location) } },
  );
  return true;
}

export function ProjectAccessProvider({ children }: { children: ReactNode }) {
  const {
    create: createControllerProject,
    getSummaryResult: getControllerProjectSummaryResult,
  } = controllerClient.projects;
  const {
    workspaceScope,
    projects,
    activeProjectId,
    createProject,
    switchProject,
    setProjectOrg,
    setProjectName,
    removeProject,
    removeProjectsByOrgId,
  } = useProjectState();
  const { user } = useAuth();
  // AuthProvider applies a new account's workspace snapshot in an effect.
  // Until then even Home could read the previous person's local project list.
  const accountScope = user?.id?.trim() || "anonymous";
  const waitingForScope = workspaceScope !== accountScope;
  const location = useLocation();
  const urlProjectId = projectIdFromSearch(location.search);
  const localProjectId = hasSupabaseConfig ? null : activeProjectId;
  const navigate = useNavigate();
  // The data router holds the live location. Outside one (a plain
  // MemoryRouter in tests) the rendered location is the best available.
  const dataRouter = useContext(UNSAFE_DataRouterContext)?.router ?? null;
  const [projectInitialized, setProjectInitialized] = useState(false);
  const [projectAccessPending, setProjectAccessPending] = useState(false);
  const [projectAccessBlocked, setProjectAccessBlocked] = useState(false);
  // The last space the controller said was deleted.
  const [lastDeletedProjectId, setLastDeletedProjectId] = useState<string | null>(null);
  const [projectAccessUnavailable, setProjectAccessUnavailable] = useState(false);
  const [bootstrapFailure, setBootstrapFailure] = useState<ProjectDiscoveryError | "provision" | null>(null);
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0);
  const retryProjectBootstrap = useCallback(() => {
    setBootstrapFailure(null);
    setProjectInitialized(false);
    setBootstrapAttempt((attempt) => attempt + 1);
  }, []);
  const [projectCapabilities, setProjectCapabilities] = useState<{
    projectId: string;
    value: ProjectCapabilities | null;
  } | null>(null);
  const projectsRef = useRef(projects);
  const activeProjectIdRef = useRef(activeProjectId);
  const projectCapabilitiesRef = useRef(projectCapabilities);
  const projectAccessPendingRef = useRef(projectAccessPending);
  const lastUrlProjectIdRef = useRef<string | null>(null);
  // The projectId this provider wrote into the URL itself, until the router
  // reports it back or another lookup starts.
  const writtenUrlProjectIdRef = useRef<string | null>(null);
  // The bootstrap lookup finishes after an await, so it writes the URL from
  // the router as it is then rather than as its effect started. None of these
  // is an effect dependency: a re-run would abort the lookup.
  const locationRef = useRef(location);
  const navigateRef = useRef(navigate);
  const dataRouterRef = useRef(dataRouter);
  const lastResolvedProjectIdRef = useRef<string | null>(null);
  const blockedProjectIdRef = useRef<string | null>(null);
  const projectSummaryRetryBackoffRef = useRef<{ projectId: string; until: number } | null>(null);
  const activeRequestRef = useRef<symbol | null>(null);
  const orgHydrationRef = useRef<{ key: string; token: symbol } | null>(null);
  const [initialStoredProjectId] = useState(() => readStoredProjectId(accountScope, waitingForScope ? {} : projects));
  const storedProjectIdRef = useRef<string | null>(initialStoredProjectId);
  const lastUserIdRef = useRef<string | null>(user?.id ?? null);

  useEffect(() => {
    projectsRef.current = projects;
    activeProjectIdRef.current = activeProjectId;
  }, [activeProjectId, projects]);

  useEffect(() => {
    projectCapabilitiesRef.current = projectCapabilities;
  }, [projectCapabilities]);

  useEffect(() => {
    locationRef.current = location;
    navigateRef.current = navigate;
    dataRouterRef.current = dataRouter;
  }, [dataRouter, location, navigate]);

  useEffect(() => {
    // The account-reset effect below clears old workspace state. Do not copy
    // its active space into a newly signed-in account before that reset runs.
    if (waitingForScope || lastUserIdRef.current !== (user?.id ?? null) || (hasSupabaseConfig && !projectInitialized)) return;
    if (activeProjectId && isUUID(activeProjectId)) {
      recordProjectOpened(activeProjectId, undefined, user?.email ?? null);
    }
  }, [activeProjectId, projectInitialized, user?.email, user?.id, waitingForScope]);

  useEffect(() => {
    projectAccessPendingRef.current = projectAccessPending;
  }, [projectAccessPending]);

  useEffect(() => {
    const normalizedUserId = user?.id ?? null;
    const previousUserId = lastUserIdRef.current;
    if (normalizedUserId === previousUserId) {
      return;
    }
    lastUserIdRef.current = normalizedUserId;
    if (previousUserId && normalizedUserId !== previousUserId) {
      clearProjectState();
      activeProjectIdRef.current = "";
      storedProjectIdRef.current = null;
      lastResolvedProjectIdRef.current = null;
      lastUrlProjectIdRef.current = null;
      writtenUrlProjectIdRef.current = null;
      activeRequestRef.current = null;
      projectSummaryRetryBackoffRef.current = null;
      writeStoredProjectId(previousUserId, null);
      clearProjectAutoCreateSuppression();
      setProjectAccessBlocked(false);
      setLastDeletedProjectId(null);
      setProjectAccessUnavailable(false);
      setProjectAccessPending(false);
      setProjectCapabilities(null);
      setBootstrapFailure(null);
      setProjectInitialized(false);
    }
  }, [user?.id]);

  useEffect(() => {
    if (waitingForScope) return;
    // Account reset can remove the previous project from the router before
    // React publishes that navigation. Never open that old URL in a new scope.
    const routedLocation = dataRouterRef.current?.state.location;
    if (routedLocation && projectIdFromSearch(routedLocation.search) !== urlProjectId) return;
    if (!hasSupabaseConfig) {
      if (!projectInitialized) {
        setProjectInitialized(true);
      }
      setProjectAccessPending(false);
      setProjectAccessBlocked(false);
      setProjectAccessUnavailable(false);
      if (localProjectId) {
        setProjectCapabilities((current) =>
          current?.projectId === localProjectId
            ? current
            : { projectId: localProjectId, value: ownerProjectCapabilities() },
        );
      }
      return;
    }

    // Selecting a deep link or clearing a denied space changes the store
    // during this lookup. Restart only for a new URL choice or account.
    // The capability refresh effect handles store-only switches separately.
    const pending = readPendingProjectSwitch();
    if (pending && urlProjectId && pending.projectId === urlProjectId) {
      clearPendingProjectSwitch();
    } else if (
      pending &&
      urlProjectId &&
      pending.projectId === activeProjectIdRef.current &&
      urlProjectId !== activeProjectIdRef.current &&
      typeof pending.at === "number" &&
      Date.now() - pending.at < 1500
    ) {
      clearPendingProjectSwitch();
    }

    if (
      projectInitialized &&
      !projectAccessPendingRef.current &&
      urlProjectId !== null &&
      urlProjectId === writtenUrlProjectIdRef.current
    ) {
      // The router publishes this provider's own projectId write in a
      // transition, a render after startup settled on the URL without it. It
      // names the space just resolved, not a new choice: looking it up again
      // would flip access back to pending and abort the conversation list.
      lastUrlProjectIdRef.current = urlProjectId;
      writtenUrlProjectIdRef.current = null;
    }
    if (
      projectInitialized &&
      !projectAccessPendingRef.current &&
      urlProjectId === lastUrlProjectIdRef.current
    ) {
      return;
    }
    if (projectInitialized && urlProjectId && blockedProjectIdRef.current === urlProjectId) {
      setProjectAccessPending(false);
      setProjectAccessBlocked(true);
      return;
    }
    const retryBackoff = projectSummaryRetryBackoffRef.current;
    if (
      urlProjectId &&
      retryBackoff?.projectId === urlProjectId &&
      retryBackoff.until > Date.now()
    ) {
      setProjectAccessPending(false);
      return;
    }

    // A new lookup supersedes a write the router has not reported back: that
    // write was overtaken, and trusting it later would skip a real visit to
    // its space.
    writtenUrlProjectIdRef.current = null;
    if (urlProjectId) {
      setProjectCapabilities((current) =>
        current?.projectId === urlProjectId ? current : null,
      );
      setProjectAccessBlocked(false);
      const existing = projectsRef.current[urlProjectId];
      if (!existing) {
        createProject({
          projectId: urlProjectId,
        });
      } else if (activeProjectIdRef.current !== urlProjectId) {
        switchProject(urlProjectId);
      }
      lastUrlProjectIdRef.current = urlProjectId;
      if (typeof window !== "undefined") {
        const runtimeWindow = window as typeof window & {
          __INSTAFY_ACTIVE_PROJECT_ID__?: string | null;
          __INSTAFY_PROJECT_INITIALIZED__?: boolean;
        };
        runtimeWindow.__INSTAFY_ACTIVE_PROJECT_ID__ = urlProjectId;
        runtimeWindow.__INSTAFY_PROJECT_INITIALIZED__ = false;
      }
    }

    let cancelled = false;
    const abortController = new AbortController();
    const requestId = Symbol("project-bootstrap");
    activeRequestRef.current = requestId;

    const failDiscovery = (reason: ProjectDiscoveryError) => {
      lastUrlProjectIdRef.current = urlProjectId;
      projectSummaryRetryBackoffRef.current = null;
      setProjectCapabilities(null);
      setBootstrapFailure(reason);
      setProjectAccessPending(false);
      publishNoActiveProject();
      setProjectInitialized(true);
    };

    const selectRecoveryProject = (projectId: string) => {
      // A remembered UUID can outlive the user-scoped workspace snapshot. Keep
      // its local identity available for Retry without granting access or
      // creating a replacement project on the controller.
      if (!projectsRef.current[projectId]) {
        createProject({ projectId });
      } else if (activeProjectIdRef.current !== projectId) {
        switchProject(projectId);
      }
      if (typeof window !== "undefined") {
        (window as Window & { __INSTAFY_ACTIVE_PROJECT_ID__?: string }).__INSTAFY_ACTIVE_PROJECT_ID__ = projectId;
      }
    };

    const resolveProject = async () => {
      let targetProjectIdForBackoff: string | null = urlProjectId;
      setBootstrapFailure(null);
      setProjectAccessPending(true);
      setProjectAccessBlocked(false);
      setProjectAccessUnavailable(false);
      try {
        let mintedProject: Awaited<ReturnType<typeof createControllerProject>> | null = null;
        let targetProjectId: string | null =
          urlProjectId ??
          lastResolvedProjectIdRef.current ??
          storedProjectIdRef.current ??
          (activeProjectIdRef.current || null);

        if (!targetProjectId || !isUUID(targetProjectId)) {
          if (isProjectAutoCreateSuppressed()) {
            storedProjectIdRef.current = null;
            lastResolvedProjectIdRef.current = null;
            lastUrlProjectIdRef.current = urlProjectId;
            writeStoredProjectId(workspaceScope, null);
            projectSummaryRetryBackoffRef.current = null;
            setProjectAccessPending(false);
            if (typeof window !== "undefined") {
              const runtimeWindow = window as typeof window & {
                __INSTAFY_ACTIVE_PROJECT_ID__?: string | null;
                __INSTAFY_PROJECT_INITIALIZED__?: boolean;
              };
              runtimeWindow.__INSTAFY_ACTIVE_PROJECT_ID__ = null;
              runtimeWindow.__INSTAFY_PROJECT_INITIALIZED__ = true;
            }
            setProjectInitialized(true);
            return;
          }
          const existing = await findExistingProject(abortController.signal);
          if (cancelled || activeRequestRef.current !== requestId) {
            return;
          }
          if (existing.status !== "success") return failDiscovery(existing.status);
          if (existing.projectId) {
            targetProjectId = existing.projectId;
          } else {
            mintedProject = await createControllerProject({
              projectType: "customer",
            });
            if (cancelled || activeRequestRef.current !== requestId) {
              return;
            }
            targetProjectId = mintedProject?.projectId ?? null;
          }
        }

        targetProjectIdForBackoff = targetProjectId;

        if (!targetProjectId || !isUUID(targetProjectId)) {
          throw new Error("Unable to resolve active project id");
        }

        let createdBecauseMissing = false;
        let projectSummaryResult = mintedProject
          ? { summary: null, notFound: false, forbidden: false, unauthorized: false }
          : await getControllerProjectSummaryResult(targetProjectId, { signal: abortController.signal });

        if (cancelled || activeRequestRef.current !== requestId) {
          return;
        }

        const projectBlocked =
          !mintedProject &&
          !projectSummaryResult.summary &&
          (projectSummaryResult.notFound ||
            projectSummaryResult.forbidden ||
            projectSummaryResult.unauthorized);
        if (projectBlocked && !urlProjectId) {
          blockedProjectIdRef.current = null;
          targetProjectIdForBackoff = null;
          removeProject(targetProjectId, { openFallback: false });
          storedProjectIdRef.current = null;
          lastResolvedProjectIdRef.current = null;
          writeStoredProjectId(workspaceScope, null);
          if (isProjectAutoCreateSuppressed()) {
            // Nothing else is looked up, so this lookup is over: a pending
            // flag left set kept "Loading this space's chats" on screen
            // after the last space this browser knew was deleted.
            setProjectAccessPending(false);
            setProjectInitialized(true);
            return;
          }
          // The remembered space is gone or closed to this account; another
          // of its spaces comes before a new one.
          const fallback = await findExistingProject(abortController.signal, targetProjectId);
          if (cancelled || activeRequestRef.current !== requestId) {
            return;
          }
          if (fallback.status !== "success") return failDiscovery(fallback.status);
          if (fallback.projectId) {
            targetProjectId = fallback.projectId;
            targetProjectIdForBackoff = targetProjectId;
            projectSummaryResult = await getControllerProjectSummaryResult(targetProjectId, {
              signal: abortController.signal,
            });
            if (cancelled || activeRequestRef.current !== requestId) {
              return;
            }
            if (projectSummaryResult.notFound || projectSummaryResult.forbidden || projectSummaryResult.unauthorized) {
              return failDiscovery("error");
            }
          } else {
            mintedProject = await createControllerProject({
              projectType: "customer",
            });
            if (cancelled || activeRequestRef.current !== requestId) {
              return;
            }
            targetProjectId = mintedProject?.projectId ?? null;
            if (!targetProjectId || !isUUID(targetProjectId)) {
              throw new Error("Unable to resolve active project id");
            }
            projectSummaryResult = { summary: null, notFound: false, forbidden: false, unauthorized: false };
          }
          createdBecauseMissing = true;
        }

        const projectSummary = projectSummaryResult.summary;
        if (cancelled || activeRequestRef.current !== requestId) {
          return;
        }

        const projectSummaryUnavailable =
          !mintedProject &&
          !projectSummary &&
          !projectSummaryResult.notFound &&
          !projectSummaryResult.forbidden &&
          !projectSummaryResult.unauthorized;

        if (projectBlocked && urlProjectId) {
          blockedProjectIdRef.current = targetProjectId;
          projectSummaryRetryBackoffRef.current = null;
          // The URL names this space, so the notice stands in for it with no
          // other space open behind it.
          publishNoActiveProject();
          removeProject(targetProjectId, { openFallback: false });
          if (storedProjectIdRef.current === targetProjectId) {
            storedProjectIdRef.current = null;
            writeStoredProjectId(workspaceScope, null);
          }
          if (lastResolvedProjectIdRef.current === targetProjectId) {
            lastResolvedProjectIdRef.current = null;
          }
          setProjectAccessPending(false);
          setProjectAccessBlocked(true);
          setProjectCapabilities(null);
          setProjectInitialized(true);
          return;
        }
        if (projectSummaryUnavailable) {
          selectRecoveryProject(targetProjectId);
          setProjectAccessUnavailable(true);
          projectSummaryRetryBackoffRef.current = {
            projectId: targetProjectId,
            until: Date.now() + PROJECT_SUMMARY_RETRY_BACKOFF_MS,
          };
          setProjectAccessPending(false);
          if (typeof window !== "undefined") {
            const runtimeWindow = window as typeof window & {
              __INSTAFY_PROJECT_INITIALIZED__?: boolean;
            };
            runtimeWindow.__INSTAFY_PROJECT_INITIALIZED__ = true;
          }
          setProjectInitialized(true);
          return;
        }
        if (cancelled || activeRequestRef.current !== requestId) {
          return;
        }
        blockedProjectIdRef.current = null;
        projectSummaryRetryBackoffRef.current = null;

        const currentProjects = projectsRef.current;
        const resolvedProjectName =
          mintedProject?.projectName?.trim() ||
          projectSummary?.projectName?.trim() ||
          null;
        clearProjectAutoCreateSuppression();
        setProjectAccessBlocked(false);

        if (currentProjects[targetProjectId]) {
          if (activeProjectIdRef.current !== targetProjectId) {
            switchProject(targetProjectId);
          }
        } else {
          createProject({
            projectId: targetProjectId,
            projectName: resolvedProjectName ?? undefined,
            orgId: mintedProject?.orgId ?? projectSummary?.orgId ?? null,
            orgName: mintedProject?.orgName ?? projectSummary?.orgName ?? null,
          });
        }

        if (projectSummary) useWorkspaceStore.getState().setProjectIdentity(targetProjectId, projectSummary);
        const resolvedOrgId = mintedProject?.orgId ?? projectSummary?.orgId ?? null;
        const resolvedOrgName = mintedProject?.orgName ?? projectSummary?.orgName ?? null;
        if (resolvedOrgId) {
          setProjectOrg(targetProjectId, {
            id: resolvedOrgId,
            name: getOrgDisplayName(resolvedOrgName),
          });
        }
        if (resolvedProjectName) {
          setProjectName(targetProjectId, resolvedProjectName);
        }

        const resolvedCapabilities = mintedProject
          ? { ...ownerProjectCapabilities(), canManageConnections: true }
          : resolveProjectCapabilities(projectSummary, user?.id ?? null);
        setProjectCapabilities({ projectId: targetProjectId, value: resolvedCapabilities });

        lastResolvedProjectIdRef.current = targetProjectId;
        lastUrlProjectIdRef.current = urlProjectId;
        storedProjectIdRef.current = targetProjectId;
        writeStoredProjectId(workspaceScope, targetProjectId);
        if (
          syncProjectIdQueryParam(
            navigateRef.current,
            dataRouterRef.current?.state.location ?? locationRef.current,
            locationRef.current.pathname,
            targetProjectId,
            { clearConversation: createdBecauseMissing || Boolean(mintedProject && !urlProjectId) },
          )
        ) {
          writtenUrlProjectIdRef.current = targetProjectId;
        }
        if (typeof window !== "undefined") {
          const runtimeWindow = window as typeof window & {
            __INSTAFY_ACTIVE_PROJECT_ID__?: string | null;
            __INSTAFY_PROJECT_INITIALIZED__?: boolean;
          };
          runtimeWindow.__INSTAFY_ACTIVE_PROJECT_ID__ = targetProjectId;
          runtimeWindow.__INSTAFY_PROJECT_INITIALIZED__ = true;
        }
        setProjectAccessPending(false);
        setProjectInitialized(true);
      } catch (error) {
        if (!cancelled && import.meta.env.DEV) {
          console.warn("Failed to resolve runtime project id", error);
        }
        if (!cancelled && activeRequestRef.current === requestId) {
          if (targetProjectIdForBackoff && isUUID(targetProjectIdForBackoff)) {
            selectRecoveryProject(targetProjectIdForBackoff);
            projectSummaryRetryBackoffRef.current = {
              projectId: targetProjectIdForBackoff,
              until: Date.now() + PROJECT_SUMMARY_RETRY_BACKOFF_MS,
            };
          }
          setProjectAccessPending(false);
          setProjectAccessBlocked(false);
          setProjectAccessUnavailable(Boolean(targetProjectIdForBackoff));
          if (!targetProjectIdForBackoff) setBootstrapFailure("provision");
          if (typeof window !== "undefined") {
            const runtimeWindow = window as typeof window & {
              __INSTAFY_PROJECT_INITIALIZED__?: boolean;
            };
            runtimeWindow.__INSTAFY_PROJECT_INITIALIZED__ = true;
          }
          setProjectInitialized(true);
        }
      } finally {
        if (activeRequestRef.current === requestId) {
          activeRequestRef.current = null;
        }
      }
    };

    void resolveProject();

    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [
    localProjectId,
    bootstrapAttempt,
    createProject,
    createControllerProject,
    getControllerProjectSummaryResult,
    urlProjectId,
    projectInitialized,
    removeProject,
    setProjectName,
    setProjectOrg,
    switchProject,
    user?.id,
    waitingForScope,
    workspaceScope,
  ]);

  useEffect(() => {
    if (!hasSupabaseConfig || waitingForScope) {
      return;
    }
    if (!projectInitialized || projectAccessPendingRef.current || activeRequestRef.current) {
      return;
    }
    const currentUserId = user?.id ?? "guest";

    const targetProjectId = urlProjectId ?? (activeProjectId && isUUID(activeProjectId) ? activeProjectId : null);
    if (!targetProjectId) {
      return;
    }
    if (blockedProjectIdRef.current === targetProjectId) {
      setProjectAccessBlocked(true);
      return;
    }
    const retryBackoff = projectSummaryRetryBackoffRef.current;
    if (
      retryBackoff?.projectId === targetProjectId &&
      retryBackoff.until > Date.now()
    ) {
      return;
    }

    const currentProject = projectsRef.current[targetProjectId];
    // The just-read summary may describe a personal space with no team.
    // A second read on every panel change would return the same answer.
    if (!currentProject || currentProject.org?.id || lastResolvedProjectIdRef.current === targetProjectId) {
      return;
    }

    const key = `${currentUserId}:${targetProjectId}`;
    if (orgHydrationRef.current?.key === key) {
      return;
    }

    const token = Symbol("org-hydration");
    const abortController = new AbortController();
    orgHydrationRef.current = { key, token };

    void (async () => {
      try {
        const result = await getControllerProjectSummaryResult(targetProjectId, { signal: abortController.signal });
        if (orgHydrationRef.current?.token !== token) {
          return;
        }
        if (result.notFound || result.forbidden || result.unauthorized) {
          blockedProjectIdRef.current = targetProjectId;
          setProjectAccessBlocked(true);
          return;
        }
        const summary = result.summary;
        if (!summary) {
          projectSummaryRetryBackoffRef.current = {
            projectId: targetProjectId,
            until: Date.now() + PROJECT_SUMMARY_RETRY_BACKOFF_MS,
          };
          return;
        }
        const resolvedCapabilities = resolveProjectCapabilities(summary, user?.id ?? null);
        setProjectCapabilities({ projectId: targetProjectId, value: resolvedCapabilities });
        useWorkspaceStore.getState().setProjectIdentity(targetProjectId, summary);
        const resolvedName = summary.projectName?.trim() ?? "";
        if (resolvedName) {
          setProjectName(targetProjectId, resolvedName);
        }
        if (!summary.orgId) {
          return;
        }
        blockedProjectIdRef.current = null;
        projectSummaryRetryBackoffRef.current = null;
        setProjectAccessBlocked(false);
        const storeSnapshot = useWorkspaceStore.getState();
        if (!storeSnapshot.projects?.[targetProjectId]) {
          createProject({
            projectId: targetProjectId,
            orgId: summary.orgId,
            orgName: summary.orgName ?? null,
          });
          return;
        }

        setProjectOrg(targetProjectId, {
          id: summary.orgId,
          name: getOrgDisplayName(summary.orgName),
        });
      } catch (error) {
        if (!abortController.signal.aborted && import.meta.env.DEV) {
          console.warn("Failed to hydrate project organization", error);
        }
      } finally {
        if (orgHydrationRef.current?.token === token) {
          orgHydrationRef.current = null;
        }
      }
    })();
    return () => {
      abortController.abort();
      if (orgHydrationRef.current?.token === token) {
        orgHydrationRef.current = null;
      }
    };
  }, [
    activeProjectId,
    createProject,
    getControllerProjectSummaryResult,
    urlProjectId,
    projectInitialized,
    setProjectName,
    setProjectOrg,
    user?.id,
    waitingForScope,
  ]);

  useEffect(() => {
    if (
      !hasSupabaseConfig ||
      waitingForScope ||
      !projectInitialized ||
      !activeProjectId ||
      !isUUID(activeProjectId) ||
      !user?.id
    ) {
      return;
    }

    const targetProjectId = activeProjectId;
    let cancelled = false;
    let refreshInFlight = false;
    let refreshRequested = false;
    let accessInvalidationVersion = 0;
    let retryTimer: number | null = null;
    let requestController: AbortController | null = null;
    let lastNotFoundCheckAt = 0;
    // The controller said the open space was deleted, so removing it also
    // drops its saved tabs. A failed access check alone never does.
    let targetDeleted = false;
    let periodicRefresh: GatedInterval | null = null;
    // A retry that came due while the tab was hidden runs when it is visible.
    let retryDeferred = false;
    // When the last check started, anchored like the periodic check's timer.
    let lastCheckStartedAt = Date.now();

    // The store can hold another space while the URL still names a blocked
    // one. This tab is not showing that other space, and checking it would
    // unblock it: its workspace would open in place of the notice, with
    // nothing said. Picking a space changes the URL.
    const urlHoldsBlockedProject = () => {
      const blockedProjectId = blockedProjectIdRef.current;
      return (
        blockedProjectId !== null &&
        blockedProjectId !== targetProjectId &&
        readUrlProjectId() === blockedProjectId
      );
    };

    const scheduleRetry = (delayMs = PROJECT_SUMMARY_RETRY_BACKOFF_MS) => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (document.visibilityState !== "hidden") {
          void refreshCapabilities();
        } else {
          retryDeferred = true;
        }
      }, delayMs);
    };

    const refreshCapabilities = async () => {
      if (cancelled || urlHoldsBlockedProject()) {
        return;
      }
      if (refreshInFlight) {
        refreshRequested = true;
        return;
      }
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      retryDeferred = false;
      lastCheckStartedAt = Date.now();
      periodicRefresh?.markRun();
      refreshInFlight = true;
      const abortController = new AbortController();
      requestController = abortController;
      const refreshVersion = accessInvalidationVersion;
      try {
        const result = await getControllerProjectSummaryResult(targetProjectId, { signal: abortController.signal });
        if (cancelled || refreshVersion !== accessInvalidationVersion) {
          return;
        }
        if (result.notFound || result.forbidden || result.unauthorized) {
          if (isProjectDeletedHere(targetProjectId)) {
            // This tab deleted it and is moving to another space already.
            return;
          }
          blockedProjectIdRef.current = targetProjectId;
          projectSummaryRetryBackoffRef.current = null;
          setProjectAccessUnavailable(false);
          setProjectCapabilities((current) =>
            current?.projectId === targetProjectId ? null : current,
          );
          setProjectAccessBlocked(true);
          // While the URL names it, the notice stands in for it: another space
          // opened behind it would show its name, files and chats there.
          const openFallback = readUrlProjectId() !== targetProjectId;
          if (!openFallback) {
            publishNoActiveProject();
          }
          removeProject(
            targetProjectId,
            targetDeleted ? { openFallback, forgetSavedTabs: true } : { openFallback },
          );
          return;
        }

        if (!result.summary) {
          setProjectAccessUnavailable(true);
          scheduleRetry();
          return;
        }

        useWorkspaceStore.getState().setProjectIdentity(targetProjectId, result.summary);
        const refreshedCapabilities = resolveProjectCapabilities(result.summary, user.id);
        setProjectCapabilities({ projectId: targetProjectId, value: refreshedCapabilities });
        if (projectSummaryRetryBackoffRef.current?.projectId === targetProjectId) {
          const projectName = result.summary.projectName?.trim();
          if (projectName) {
            setProjectName(targetProjectId, projectName);
          }
          if (result.summary.orgId) {
            setProjectOrg(targetProjectId, {
              id: result.summary.orgId,
              name: getOrgDisplayName(result.summary.orgName),
            });
          }
        }
        blockedProjectIdRef.current = null;
        projectSummaryRetryBackoffRef.current = null;
        setProjectAccessBlocked(false);
        setProjectAccessUnavailable(false);
        setBootstrapFailure(null);
      } catch (error) {
        if (!abortController.signal.aborted && import.meta.env.DEV) {
          console.warn("Failed to refresh project access", error);
        }
        if (!cancelled && !abortController.signal.aborted) {
          setProjectAccessUnavailable(true);
          scheduleRetry();
        }
      } finally {
        if (requestController === abortController) requestController = null;
        refreshInFlight = false;
        if (refreshRequested && !cancelled) {
          refreshRequested = false;
          void refreshCapabilities();
        }
      }
    };

    // Coming back to the tab re-checks on the same terms as the polling
    // gate's wake, which a return also triggers: only once the last check is
    // 30 s old, and never as a second check behind one already under way.
    const handleFocus = () => {
      if (!refreshInFlight && Date.now() - lastCheckStartedAt >= POLLING_WAKE_MIN_GAP_MS) {
        void refreshCapabilities();
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible" && retryDeferred) {
        void refreshCapabilities();
      }
    };
    const handleAccessChanged = (event: Event) => {
      const detail = (event as CustomEvent<ProjectAccessRefreshEventDetail>).detail;
      const deletedOrgId = detail?.deletedOrgId ?? null;
      if (deletedOrgId) {
        if (projectsRef.current[targetProjectId]?.org?.id !== deletedOrgId || urlHoldsBlockedProject()) {
          // The open space is in another team, or already blocked: only this
          // tab's lists change.
          removeProjectsByOrgId(deletedOrgId, { forgetSavedTabs: true });
          return;
        }
        if (isProjectDeletedHere(targetProjectId)) {
          // This tab deleted the team and navigates away by itself.
          return;
        }
        // The open space was in the team, and its own notice never came (the
        // stream reconnected in between, say). Drop the team's other spaces
        // and leave the open one to the refresh below, which finds it gone
        // and blocks it: removing it first would open another space.
        setLastDeletedProjectId(targetProjectId);
        targetDeleted = true;
        for (const [projectId, project] of Object.entries(projectsRef.current)) {
          if (projectId !== targetProjectId && project.org?.id === deletedOrgId) {
            removeProject(projectId, { forgetSavedTabs: true });
          }
        }
      }
      const deletedProjectId = detail?.deletedProjectId ?? null;
      if (deletedProjectId) {
        // Named even for a space this tab is deleting: if that delete fails
        // after all, the space's notice still says it was deleted.
        setLastDeletedProjectId(deletedProjectId);
        if (deletedProjectId !== targetProjectId || urlHoldsBlockedProject()) {
          // Only this tab's lists change; access to the open space did not.
          // That holds for a team this tab is deleting too: a space announced
          // deleted is gone even if the team delete then fails.
          removeProject(deletedProjectId, { forgetSavedTabs: true });
          return;
        }
        // The open space: the refresh below finds it gone and blocks it.
        targetDeleted = true;
        if (isProjectDeletedHere(deletedProjectId)) {
          // The tab that deleted it navigates away by itself.
          return;
        }
      }
      if (detail?.projectId && detail.projectId !== targetProjectId) {
        return;
      }
      accessInvalidationVersion += 1;
      requestController?.abort();
      setProjectCapabilities((current) =>
        current?.projectId === targetProjectId ? null : current,
      );
      void refreshCapabilities();
    };
    const handleProjectNotFound = (event: Event) => {
      const detail = (event as CustomEvent<ControllerProjectNotFoundDetail>).detail;
      if (detail?.projectId !== targetProjectId) {
        return;
      }
      // A read of the open space got a 404. Check the space itself, which
      // also blocks it in a hidden tab, at most once per backoff.
      const now = Date.now();
      if (now - lastNotFoundCheckAt < PROJECT_SUMMARY_RETRY_BACKOFF_MS) {
        return;
      }
      lastNotFoundCheckAt = now;
      void refreshCapabilities();
    };
    const handleStreamReconnected = () => {
      void refreshCapabilities();
    };
    periodicRefresh = startGatedInterval(() => {
      if (!refreshInFlight) {
        void refreshCapabilities();
      }
    }, PROJECT_CAPABILITY_REFRESH_INTERVAL_MS);

    // A warm link selects its new space before the lookup settles. Recheck
    // the backoff when pending clears, even if the active ID did not change.
    const initialRetry = projectSummaryRetryBackoffRef.current;
    if (!projectAccessPending && initialRetry?.projectId === targetProjectId) {
      scheduleRetry(Math.max(0, initialRetry.until - Date.now()));
    } else if (
      projectCapabilitiesRef.current?.projectId !== targetProjectId &&
      blockedProjectIdRef.current !== targetProjectId &&
      !projectAccessPending &&
      readUrlProjectId() !== targetProjectId
    ) {
      // A store-only switch (no URL change) arrives with no capabilities and
      // nothing to trigger the URL bootstrap lookup. Resolve access now; the
      // composer stays locked until then and the periodic refresh alone would
      // hold it for a minute. When the URL already names the space, the
      // bootstrap effect owns the lookup.
      void refreshCapabilities();
    }

    window.addEventListener("focus", handleFocus);
    window.addEventListener(PROJECT_ACCESS_REFRESH_EVENT, handleAccessChanged);
    window.addEventListener(CONTROLLER_PROJECT_NOT_FOUND_EVENT, handleProjectNotFound);
    window.addEventListener("instafy:controller-stream-reconnected", handleStreamReconnected);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      cancelled = true;
      requestController?.abort();
      periodicRefresh?.stop();
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener(PROJECT_ACCESS_REFRESH_EVENT, handleAccessChanged);
      window.removeEventListener(CONTROLLER_PROJECT_NOT_FOUND_EVENT, handleProjectNotFound);
      window.removeEventListener("instafy:controller-stream-reconnected", handleStreamReconnected);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [
    activeProjectId,
    getControllerProjectSummaryResult,
    projectAccessPending,
    projectInitialized,
    removeProject,
    removeProjectsByOrgId,
    setProjectName,
    setProjectOrg,
    user?.id,
    waitingForScope,
  ]);

  const confirmedSpace = activeProjectId && projectCapabilities?.projectId === activeProjectId
    ? projectCapabilities : null;
  const activeCapabilities = confirmedSpace?.value ?? null;
  const projectAccessConfirmed = !hasSupabaseConfig || confirmedSpace !== null;
  const capabilitiesResolved = !hasSupabaseConfig || activeCapabilities !== null;
  const projectAccessDeleted = useMemo(() => {
    if (!projectAccessBlocked) {
      return false;
    }
    return urlProjectId !== null &&
      (urlProjectId === lastDeletedProjectId || isProjectDeletedHere(urlProjectId));
  }, [lastDeletedProjectId, urlProjectId, projectAccessBlocked]);

  const value = useMemo<ProjectAccessContextValue>(
    () => ({
      projectInitialized,
      projectAccessPending,
      projectAccessBlocked,
      projectAccessDeleted,
      projectAccessUnavailable,
      projectAccessConfirmed,
      projectDiscoveryError: bootstrapFailure === "provision" ? null : bootstrapFailure,
      projectProvisionFailed: bootstrapFailure === "provision",
      retryProjectBootstrap,
      projectCapabilitiesResolved: capabilitiesResolved,
      effectiveProjectRole: activeCapabilities?.effectiveRole ?? null,
      canWriteProject: activeCapabilities?.canWrite ?? !hasSupabaseConfig,
      canShareProject: activeCapabilities?.canShare ?? !hasSupabaseConfig,
      canManageProject: activeCapabilities?.canManage ?? !hasSupabaseConfig,
      canManageConnections: activeCapabilities?.canManageConnections ?? false,
      chatAttachments: resolveChatAttachmentsMode(hasSupabaseConfig, activeCapabilities),
    }),
    [
      activeCapabilities,
      capabilitiesResolved,
      projectAccessConfirmed,
      projectAccessBlocked,
      projectAccessDeleted,
      projectAccessUnavailable,
      projectAccessPending,
      projectInitialized,
      bootstrapFailure,
      retryProjectBootstrap,
    ]
  );

  if (waitingForScope) return <StudioEntryFrame />;
  return <ProjectAccessContext.Provider value={value}>{children}</ProjectAccessContext.Provider>;
}

export function useProjectAccess(): ProjectAccessContextValue {
  const context = useContext(ProjectAccessContext);
  if (!context) {
    throw new Error("useProjectAccess must be used within a ProjectAccessProvider");
  }
  return context;
}

export function useOptionalProjectAccess(): ProjectAccessContextValue | null {
  return useContext(ProjectAccessContext);
}
