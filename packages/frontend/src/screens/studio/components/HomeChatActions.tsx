import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChatLines, Link } from "iconoir-react";
import { isCurrentAccountSelected } from "../../../auth/session";
import { Button, IconButton } from "../../../components/Button";
import { Field } from "../../../components/Field";
import { DelayedOpeningStatus } from "../../../components/OpeningStatus";
import { Select } from "../../../components/Select";
import { Text } from "../../../components/Text";
import { StudioDialogBody, StudioDialogHeader } from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { beginAccountNavigation } from "../../../navigation/accountNavigation";
import { getOrgDisplayName } from "../../../org/orgNaming";
import { spaceDisplayName } from "../../../projects/spaceName";
import { useAuth } from "../../../providers/AuthProvider";
import { controllerClient, type ControllerProjectSummary } from "../../../sdk/instafy";
import { isAccountSwitchingAllowed } from "../../../services/runtimeController/core";
import { getHomeChat, homeAccount, openHomeChat, type HomeAccount, type HomeChat } from "../../../services/runtimeController/home";
import { useStatus } from "../../../status/useStatus";
import { isUUID } from "../../../utils/uuid";
import { SpaceConnections, type SpaceOption } from "./SpaceConnections";

type Props = {
  activeProjectId: string | null;
  shortcut?: { cancel: () => void; unavailable: () => void };
  onOpen: (projectId: string, conversationId: string) => void;
};

export function HomeChatActions(props: Props) {
  const { user, session, loading } = useAuth();
  const available = user && session?.user?.id === user.id && session.access_token &&
    isCurrentAccountSelected() && isAccountSwitchingAllowed();
  const fallback = props.shortcut?.unavailable;
  useEffect(() => {
    if (!loading && !available) fallback?.();
  }, [loading, available, fallback]);
  if (loading || !available) return null;
  return <AccountActions key={user.id} userId={user.id} accessToken={session.access_token} {...props} />;
}

function AccountActions({ activeProjectId, onOpen, shortcut, userId, accessToken }: Props & { userId: string; accessToken: string }) {
  const { showStatus } = useStatus();
  const [home, setHome] = useState<HomeChat | null>();
  const [dialog, setDialog] = useState<"setup" | "manage" | null>(null);
  const [opening, setOpening] = useState(false);
  const actions = useRef({ onOpen, shortcut });
  useLayoutEffect(() => { actions.current = { onOpen, shortcut }; });
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const account = useMemo(() => homeAccount(userId, accessToken, () => mounted.current), [userId, accessToken]);

  // The controller rechecks ownership, privacy and availability on every read.
  // Never create a chat or visit Activity just to resume an existing conversation.
  useEffect(() => {
    let current = true;
    const latest = actions.current.shortcut ? beginAccountNavigation() : null;
    const reader = { ...account, isCurrent: () => current && account.isCurrent() && (!latest || latest()) };
    void getHomeChat(reader).then(result => {
      if (!reader.isCurrent()) return;
      if (latest && result) {
        actions.current.onOpen(result.projectId, result.conversationId);
        return;
      }
      setHome(result);
      if (latest) setDialog("setup");
    }).catch(() => {
      if (reader.isCurrent()) actions.current.shortcut?.unavailable();
    });
    return () => { current = false; };
  }, [account]);

  if (home === undefined) return null;
  const open = async (projectId: string) => {
    if (opening) return;
    const latest = beginAccountNavigation();
    setOpening(true);
    try {
      const chat = await openHomeChat(account, projectId);
      if (!account.isCurrent() || !latest()) return;
      onOpen(chat.projectId, chat.conversationId);
    } catch {
      if (!account.isCurrent() || !latest()) return;
      showStatus("Couldn’t open Home chat. Please try again.", "error", 4000);
      // Another tab may have chosen the space or removed the old chat.
      const current = await getHomeChat(account).catch(() => undefined);
      if (current !== undefined && account.isCurrent() && latest()) {
        setHome(current);
        if (current) {
          if (shortcut) shortcut.cancel();
          else setDialog(null);
        }
      }
    } finally {
      setOpening(false);
    }
  };

  const spaceDialog = dialog && <SpaceDialog account={account} homeProjectId={home?.projectId} activeProjectId={activeProjectId}
    onClose={() => {
      if (shortcut) shortcut.cancel();
      else setDialog(null);
    }} onCreate={dialog === "setup" ? open : undefined} opening={opening} />;
  if (shortcut) return spaceDialog;

  return <div className="flex shrink-0 items-center gap-1">
    <Button variant="secondary" preset="inline" data-testid="home-open-chat"
      title="Open Home chat" aria-label="Open Home chat" isPending={opening} onPress={() => home ? void open(home.projectId) : setDialog("setup")}>
      <ChatLines className="h-4 w-4" aria-hidden />
      <span className="hidden @min-[21rem]/home:inline @min-[26rem]/home:hidden">Chat</span>
      <span className="hidden @min-[26rem]/home:inline">Home chat</span>
    </Button>
    <IconButton variant="ghost" tone="muted" size="sm" isDisabled={opening}
      aria-label="Manage connected spaces" title="Manage connected spaces" data-testid="home-manage-spaces"
      onPress={() => setDialog("manage")}>
      <Link className="h-4 w-4" aria-hidden />
    </IconButton>
    {spaceDialog}
  </div>;
}

function spaceOptions(projects: ControllerProjectSummary[], userId: string): SpaceOption[] {
  const spaces = projects.filter(project => project.ownerUserId === userId && project.status === "active" &&
    project.projectType === "customer" && isUUID(project.projectId)).map(project => ({
      id: project.projectId,
      label: `${spaceDisplayName(project.projectName)} · ${getOrgDisplayName(project.orgName)}`,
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

function SpaceDialog({ account, homeProjectId, activeProjectId, onClose, onCreate, opening }: {
  account: HomeAccount;
  homeProjectId?: string;
  activeProjectId: string | null;
  onClose: () => void;
  onCreate?: (projectId: string) => void;
  opening: boolean;
}) {
  const fieldId = useId();
  const [spaces, setSpaces] = useState<SpaceOption[] | null>();
  const [selectedId, setSelectedId] = useState(homeProjectId ?? activeProjectId);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const busy = saving || opening;
  const title = onCreate ? "Set up Home chat" : "Connected spaces";
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setSpaces(undefined);
    void controllerClient.projects.listResult({ signal }).then(result => {
      if (signal.aborted || !account.isCurrent()) return;
      setSpaces(result.status === "success" ? spaceOptions(result.projects, account.expectedUserId) : null);
    }).catch(() => { if (!signal.aborted) setSpaces(null); });
    return () => controller.abort();
  }, [account, attempt]);
  const source = spaces?.find(space => space.id === selectedId) ?? spaces?.[0];

  return <StudioDialogModal isOpen isDismissable={!busy} isKeyboardDismissDisabled={busy} onOpenChange={open => { if (!open && !busy) onClose(); }}
    dialogAriaLabel={title} layout="editor" gutter="responsive">
    <StudioDialogHeader title={title} onClose={onClose} closeButtonDisabled={busy}
      description={onCreate ? "Your private chat uses the agent, files and billing of the space you choose." : undefined} />
    {spaces && source ?
      <SpaceConnections key={source.id} account={account} source={source} spaces={spaces} busy={busy} setSaving={setSaving}
        defaultAction={onCreate && <Button variant="primary" preset="form" isDisabled={saving} isPending={opening}
          data-testid="home-create-chat" onPress={() => onCreate(source.id)}>Create Home chat</Button>}>
        <Field label={onCreate ? "Home space" : "Space to manage"} htmlFor={fieldId}>
          <Select id={fieldId} value={source.id} disabled={busy} onChange={event => setSelectedId(event.target.value)}
            data-testid="home-space-select">
            {spaces.map(space => <option key={space.id} value={space.id}>
              {space.label}{space.id === homeProjectId ? " (Home)" : ""}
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
        : <Text as="p" tone="muted">Create a space of your own to get started.</Text>}
    </StudioDialogBody>}
  </StudioDialogModal>;
}
