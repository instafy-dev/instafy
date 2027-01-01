import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChatLines, Link } from "iconoir-react";
import { isCurrentAccountSelected } from "../../../auth/session";
import { Button, IconButton } from "../../../components/Button";
import { Field } from "../../../components/Field";
import { DelayedOpeningStatus } from "../../../components/OpeningStatus";
import { Select } from "../../../components/Select";
import { Text } from "../../../components/Text";
import { StudioDialogBody, StudioDialogFooter, StudioDialogHeader } from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { beginAccountNavigation } from "../../../navigation/accountNavigation";
import { getOrgDisplayName } from "../../../org/orgNaming";
import { canManageSpaceConnections } from "../../../projects/projectCapabilities";
import { realSpaceName, spaceDisplayName } from "../../../projects/spaceName";
import { useAuth } from "../../../providers/AuthProvider";
import { controllerClient, type ControllerProjectSummary } from "../../../sdk/instafy";
import { ControllerApiError, isAccountSwitchingAllowed } from "../../../services/runtimeController/core";
import { getHomeChat, homeAccount, openHomeChat, type HomeAccount } from "../../../services/runtimeController/home";
import { useStatus } from "../../../status/useStatus";
import { isUUID } from "../../../utils/uuid";
import { ChatActionCard } from "./ChatActionCard";
import { SpaceConnections, SpaceTargetSelect, useConnectionTargets, type SpaceOption } from "./SpaceConnections";

type Props = {
  activeProjectId: string | null;
  shortcut?: { allowCreate: boolean; cancel: () => void; unavailable: () => void };
  onOpen: (projectId: string, conversationId: string) => void;
};

export function useHomeAccount(unavailable?: () => void) {
  const { user, session, loading } = useAuth();
  const userId = user?.id;
  const token = !loading && userId && session?.user?.id === userId && session.access_token &&
    isCurrentAccountSelected() && isAccountSwitchingAllowed() ? session.access_token : null;
  const current = useRef<HomeAccount | null>(null);
  const account = useMemo(() => {
    if (!userId || !token) return null;
    const owner: HomeAccount = homeAccount(userId, token, () => current.current === owner);
    return owner;
  }, [userId, token]);
  useLayoutEffect(() => {
    current.current = account;
    return () => { current.current = null; };
  }, [account]);
  useEffect(() => {
    if (!loading && !account) unavailable?.();
  }, [loading, account, unavailable]);
  return account;
}

export function HomeChatActions(props: Props) {
  const account = useHomeAccount(props.shortcut?.unavailable);
  return account && <AccountActions key={account.expectedUserId} account={account} {...props} />;
}

export function ManageSpaceConnections({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const account = useHomeAccount(onClose);
  return account && <SpaceDialog key={projectId} account={account} projectId={projectId} onClose={onClose} />;
}

function AccountActions({ activeProjectId, onOpen, shortcut, account }: Props & { account: HomeAccount }) {
  const { showStatus } = useStatus();
  const [selection, setSelection] = useState<Awaited<ReturnType<typeof getHomeChat>>>();
  const [dialog, setDialog] = useState<"setup" | "lastSlot" | "manage" | null>(null);
  const [opening, setOpening] = useState(false);
  const actions = useRef({ onOpen, shortcut, showStatus });
  useLayoutEffect(() => { actions.current = { onOpen, shortcut, showStatus }; });

  // Activity only inspects the binding. A visit from a bookmark can resume
  // a chat, but only a Home press or confirmation can create one.
  const resolve = useCallback(async (reader: HomeAccount, intent: "inspect" | "visit" | "create", confirmLastSlot = false) => {
    try {
      if (intent !== "create") {
        const result = await getHomeChat(reader);
        if (!reader.isCurrent()) return;
        setSelection(result);
        if (intent === "inspect") return;

        const { home, personalSpace } = result;
        if (home && (!personalSpace || home.isPersonalHome)) {
          actions.current.onOpen(home.projectId, home.conversationId);
          return;
        }
        if (!personalSpace) {
          actions.current.shortcut?.unavailable();
          return;
        }
        if (home || actions.current.shortcut?.allowCreate === false) {
          setDialog("setup");
          return;
        }
      }
      const chat = await openHomeChat(reader, confirmLastSlot);
      if (!reader.isCurrent()) return;
      setSelection({ home: chat, personalSpace: true });
      setDialog(null);
      actions.current.onOpen(chat.projectId, chat.conversationId);
    } catch (error) {
      if (!reader.isCurrent() || intent === "inspect") return;
      if (error instanceof ControllerApiError && error.code === "home_last_organization_slot") {
        setDialog("lastSlot");
        return;
      }
      const { shortcut, showStatus } = actions.current;
      if (!(shortcut && error instanceof ControllerApiError && error.status === 404)) {
        const limit = error instanceof ControllerApiError && error.code === "organization_limit_reached";
        showStatus(limit
          ? "Your account has reached its organization limit. Contact your administrator to make room for Home."
          : "Couldn’t open Home chat. Please try again.", "error", limit ? 8000 : 4000);
      }
      shortcut?.unavailable();
    }
  }, []);

  useEffect(() => {
    let current = true;
    const latest = actions.current.shortcut ? beginAccountNavigation() : null;
    const reader = { ...account, isCurrent: () => current && account.isCurrent() && (!latest || latest()) };
    void resolve(reader, latest ? "visit" : "inspect");
    return () => { current = false; };
  }, [account, resolve]);

  if (!selection) return null;
  const { home, personalSpace } = selection;
  const close = () => shortcut ? shortcut.cancel() : setDialog(null);
  const open = async (intent: "visit" | "create") => {
    if (opening) return;
    const latest = beginAccountNavigation();
    setOpening(true);
    await resolve({ ...account, isCurrent: () => account.isCurrent() && latest() }, intent, dialog === "lastSlot");
    setOpening(false);
  };

  const setup = (dialog === "setup" || dialog === "lastSlot") && <StudioDialogModal isOpen isDismissable={!opening} isKeyboardDismissDisabled={opening}
    onOpenChange={visible => { if (!visible && !opening) close(); }} dialogAriaLabel="Create personal Home" layout="editor" gutter="responsive">
    <StudioDialogHeader title="Create personal Home" onClose={close} closeButtonDisabled={opening}
      description={dialog === "lastSlot"
        ? "Home will use your last organization slot. You won’t be able to create another team unless you free a slot or your administrator raises the limit."
        : home
        ? "Your previous chat, connections and schedules stay in their original space. You choose what to connect to your new private Home."
        : "Home gives this account a private space and chat. You can connect other spaces later."} />
    <StudioDialogFooter padding="default" className="flex flex-wrap justify-end gap-2">
      {home && <Button variant="ghost" preset="form" isDisabled={opening} data-testid="home-open-previous"
        onPress={() => {
          if (!account.isCurrent()) return;
          setDialog(null);
          onOpen(home.projectId, home.conversationId);
        }}>Open previous chat</Button>}
      <Button variant="primary" preset="form" isPending={opening} data-testid="home-create-chat" onPress={() => void open("create")}>
        {dialog === "lastSlot" ? "Use last slot" : "Create personal Home"}
      </Button>
    </StudioDialogFooter>
  </StudioDialogModal>;
  if (shortcut) return setup;

  return <div className="flex shrink-0 items-center gap-1">
    {(home || personalSpace) && <Button variant="secondary" preset="inline" data-testid="home-open-chat"
      title="Open Home chat" aria-label="Open Home chat" isPending={opening}
      onPress={() => void open("visit")}>
      <ChatLines className="h-4 w-4" aria-hidden />
      <span className="hidden @min-[21rem]/home:inline @min-[26rem]/home:hidden">Chat</span>
      <span className="hidden @min-[26rem]/home:inline">Home chat</span>
    </Button>}
    <IconButton variant="ghost" tone="muted" size="sm" isDisabled={opening}
      aria-label="Manage connected spaces" title="Manage connected spaces" data-testid="home-manage-spaces"
      onPress={() => setDialog("manage")}>
      <Link className="h-4 w-4" aria-hidden />
    </IconButton>
    {setup}
    {dialog === "manage" && <SpaceDialog account={account} projectId={home?.projectId ?? activeProjectId} fromActivity onClose={close} />}
  </div>;
}

function spaceOptions(projects: ControllerProjectSummary[], userId: string): SpaceOption[] {
  const spaces = projects.filter(project => canManageSpaceConnections(project, userId) && isUUID(project.projectId)).map(project => ({
      id: project.projectId,
      name: realSpaceName(project.projectName),
      label: project.isPersonalHome ? "Personal Home" : `${spaceDisplayName(project.projectName)} · ${getOrgDisplayName(project.orgName)}`,
    }));
  // Only surface a short identifier when even the team name is ambiguous.
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { label } of spaces) {
    if (seen.has(label)) duplicates.add(label);
    seen.add(label);
  }
  return spaces.map(space => duplicates.has(space.label) ? { ...space, label: `${space.label} · ${space.id.slice(0, 8)}` } : space);
}

function useOwnedSpaces(account: HomeAccount, attempt: number) {
  const [projects, setProjects] = useState<ControllerProjectSummary[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setProjects(undefined);
    void controllerClient.projects.listResult({ signal }).then(result => {
      if (signal.aborted || !account.isCurrent()) return;
      setProjects(result.status === "success" ? result.projects : null);
    }).catch(() => { if (!signal.aborted && account.isCurrent()) setProjects(null); });
    return () => controller.abort();
  }, [account, attempt]);
  const spaces = useMemo(() => projects && spaceOptions(projects, account.expectedUserId), [projects, account]);
  return { spaces, projects };
}

type SpaceAccessProps = {
  account: HomeAccount;
  projectId: string;
  question: string;
  busy: boolean;
  onApprove: (space: SpaceOption) => void;
  onDismiss: () => void;
};

export function SpaceAccessPicker(props: SpaceAccessProps) {
  return <AccessTargets key={`${props.account.expectedUserId}:${props.projectId}`} {...props} />;
}

// A name in the person's own question only suggests a choice. Match whole
// names before filtering out non-owned spaces, existing connections and self.
function namedSpace(projects: ControllerProjectSummary[], question: string) {
  const matches = projects.filter(({ projectName }) => {
    const name = realSpaceName(projectName);
    if (!name) return false;
    const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${literal}(?![\\p{L}\\p{N}_-])`, "iu").test(question);
  });
  if (!matches.length) return undefined;
  return matches.length === 1 ? matches[0].projectId : "";
}

function AccessTargets({ account, projectId, question, busy, onApprove, onDismiss }: SpaceAccessProps) {
  const [attempt, setAttempt] = useState(0);
  const [chosen, setTarget] = useState<string>();
  const { spaces, projects } = useOwnedSpaces(account, attempt);
  const source = spaces?.find(space => space.id === projectId);
  const { connections, available, full } = useConnectionTargets(account, source?.id, spaces ?? [], attempt);
  const suggestion = namedSpace(projects ?? [], question) ?? (available.length === 1 ? available[0].id : undefined);
  const canChoose = source && !full && available.length > 0;
  const selected = canChoose ? available.find(space => space.id === (chosen ?? suggestion)) : undefined;
  const label = (space: SpaceOption) => space.name && !projects?.some(other =>
    other.projectId !== space.id && realSpaceName(other.projectName)?.toLowerCase() === space.name?.toLowerCase())
    ? space.name : space.label;
  const title = <div className={selected ? "flex items-center justify-between gap-2" : "space-y-2"}>
    <span className="block min-w-0 break-words">
      {selected ? <>Connect <bdi>{label(selected)}</bdi>?</> : "Connect a space?"}
    </span>
    {canChoose && (!selected || available.length > 1) && <SpaceTargetSelect inline available={available}
      value={selected?.id ?? ""} busy={busy} onChange={setTarget} />}
  </div>;
  return <ChatActionCard title={title} actions={[]} testId="space-access-card"
    className="w-full max-w-[26rem] px-3.5 py-3 !shadow-none">
    {spaces === null || connections === null ? <div role="alert">
      <Text tone="danger">Couldn’t load your spaces.</Text>
      <Button variant="ghost" preset="inline" onPress={() => setAttempt(n => n + 1)}>Retry</Button>
    </div>
      : spaces === undefined || (source && !connections) ? <DelayedOpeningStatus>Loading spaces</DelayedOpeningStatus>
      : !source ? <Text tone="muted">Only the space owner can connect spaces.</Text>
      : full ? <Text tone="muted">All eight connections are in use.</Text>
      : !available.length ? <Text tone="muted">No other spaces you own are available to connect.</Text>
      : selected && <Text variant="bodyCompact" className="break-words">
        In your private <bdi>{label(source)}</bdi> chats, AI can read excerpts from shared chats in <bdi>{label(selected)}</bdi> until you disconnect.
      </Text>}
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {canChoose && <Button variant="primary" size="sm" radius="full" isDisabled={!selected} isPending={busy}
        data-testid="space-access-approve" onPress={() => { if (selected && account.isCurrent()) onApprove(selected); }}>
        Connect &amp; continue
      </Button>}
      <Button variant="ghost" size="sm" radius="full" isDisabled={busy} data-testid="space-access-dismiss" onPress={onDismiss}>Not now</Button>
    </div>
  </ChatActionCard>;
}

function SpaceDialog({ account, projectId, fromActivity, onClose }: {
  account: HomeAccount;
  fromActivity?: boolean;
  projectId: string | null;
  onClose: () => void;
}) {
  const fieldId = useId();
  const [selectedId, setSelectedId] = useState(projectId);
  const [busy, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { spaces } = useOwnedSpaces(account, attempt);
  // Activity is account-wide. A space menu must never silently open a different space.
  const source = spaces?.find(space => space.id === selectedId) ?? (fromActivity ? spaces?.[0] : undefined);

  return <StudioDialogModal isOpen isDismissable={!busy} isKeyboardDismissDisabled={busy} onOpenChange={open => { if (!open && !busy) onClose(); }}
    dialogAriaLabel="Connected spaces" layout="editor" gutter="responsive">
    <StudioDialogHeader title="Connected spaces" onClose={onClose} closeButtonDisabled={busy} />
    {spaces && source ?
      <SpaceConnections key={source.id} account={account} source={source} spaces={spaces} busy={busy} setSaving={setSaving}>
        <Field label="Space to manage" htmlFor={fieldId}>
          <Select id={fieldId} value={source.id} disabled={busy} onChange={event => setSelectedId(event.target.value)}
            data-testid="home-space-select">
            {spaces.map(space => <option key={space.id} value={space.id}>
              {space.label}
            </option>)}
          </Select>
        </Field>
      </SpaceConnections>
    : <StudioDialogBody>
      {spaces === undefined ? <DelayedOpeningStatus>Loading spaces</DelayedOpeningStatus>
        : spaces === null ? <div role="alert">
          <Text tone="danger">Couldn’t load your spaces.</Text>
          <Button variant="ghost" preset="inline" onPress={() => setAttempt(n => n + 1)}>Retry</Button>
        </div>
        : <Text as="p" tone="muted">{fromActivity ? "Create a space of your own to get started." : "You can no longer manage connections for this space."}</Text>}
    </StudioDialogBody>}
  </StudioDialogModal>;
}
