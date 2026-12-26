import { Group } from "iconoir-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../../../components/Button";
import { Select } from "../../../../components/Select";
import { PreviewSessionAudience, type PreviewSessionCandidate } from "../PreviewSessionAudience";
import { ParticipantAvatar } from "../ParticipantAvatar";
import { registerOpenPreviewSession } from "../../../../notifications/openConversations";
import { StudioDialogBody, StudioDialogHeader } from "../../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../../components/aria/StudioModal";
import type { useSiteHost } from "./useSiteHost";
import { setLocationStopped, type LocationSiteMeta } from "./locationSites";
import { connectPreviewGroup, EMPTY_GROUP, type GroupAction } from "./previewGroup";
import { usePreviewFeedbackTimer } from "./usePreviewFeedbackTimer";

type GroupHost = ReturnType<typeof useSiteHost>["group"];
const ALONE = "You’re the only one here. Sharing is off.";

export function usePreviewGroup(host: GroupHost, enabled: boolean, projectId: string, previewId: string,
  previewGeneration?: string, conversationId?: string | null, hasCandidates = false) {
  const { userId, documentKey, post, broker, activities, supported } = host;
  const [state, setState] = useState(EMPTY_GROUP);
  const [choice, setChoice] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [notice, setNotice] = useState<"ended" | "interrupted" | null>(null);
  const activity = activities.find(item => item.id === choice)?.id ?? activities[0]?.id ?? "active";
  const activityRef = useRef(activity);
  activityRef.current = activity;
  const client = useRef<ReturnType<typeof connectPreviewGroup> | null>(null);
  const closeDocument = useCallback(() => {
    client.current?.dispose();
    client.current = null;
  }, []);
  const visible = Boolean(enabled && supported && userId && conversationId && previewGeneration);
  const timing = usePreviewFeedbackTimer(5000, () => setNotice(null), !notice || !visible, notice);
  useEffect(() => {
    setOpen(false);
    setNotice(null);
    setState(EMPTY_GROUP);
    if (!visible || !userId || !conversationId || !previewGeneration || !broker.current) return;
    const connection = connectPreviewGroup({
      projectId, previewId, previewGeneration, conversationId, userId, broker: broker.current, deliver: post,
      activity: () => activityRef.current, onState: setState,
      onEnded: () => { setOpen(false); setNotice("ended"); },
      onInterrupted: () => setNotice("interrupted"),
    });
    client.current = connection;
    return closeDocument;
  }, [visible, projectId, previewId, previewGeneration, conversationId, userId, documentKey, post, broker, closeDocument]);

  const { session, watching, reconnecting, disconnected, error } = state;
  const me = session?.members.find(m => m.userId === userId);
  const others = session?.members.filter(m => m.userId !== userId) ?? [];
  const joined = others.filter(m => m.status === "joined");
  const owner = session?.organizerUserId === userId;
  const invited = me?.status === "invited";
  const showControls = visible && !state.unavailable && (!!session || hasCandidates);
  const canStart = !session && !disconnected && hasCandidates;
  const alone = joined.length === 0;
  useEffect(() => {
    if (!visible || state.unavailable || !conversationId) return;
    return registerOpenPreviewSession(conversationId, previewId);
  }, [visible, state.unavailable, conversationId, previewId]);
  // A new invitation or a reopened group needs a choice once, not on every poll.
  const needsChoice = invited || (me?.status === "joined" && !state.viewing);
  useEffect(() => { if (needsChoice) setOpen(true); }, [needsChoice, session?.sessionId]);
  const act = (action: GroupAction) => {
    setDeclining(action.op === "decline");
    void client.current?.act(action);
  };
  const pause = () => { setOpen(false); void client.current?.pause(); };
  const label = joined.length === 1 ? joined[0].name : (joined.length + 1) + " in group";
  const reconnectMessage = reconnecting
    ? "Reconnecting to the group. Sharing will resume automatically with a fresh GPS position."
    : null;
  const interruptionText = disconnected ? "Group sharing stopped on this device. Open Group to share again when connected."
    : alone ? ALONE : "Group sharing stopped on this device. Open Group to share again.";
  const interruption = !open && notice === "interrupted" && me?.status === "joined" && !watching
    ? { text: interruptionText, testId: "preview-session-interrupted", timing }
    : null;
  return {
    ...state, projectId, closeDocument, me, others, joined, owner, invited, declining, alone, visible: showControls, activity, activities, reconnectMessage,
    choose: setChoice, open: showControls && open, setOpen, act, pause,
    notice: !open && notice === "ended" && !session
      ? { text: "Group session ended", testId: "preview-session-ended", timing }
      : interruption,
    view: () => { client.current?.view(); setOpen(false); },
    navigation: showControls && (canStart || invited || me?.status === "joined") ? {
      expanded: open, toggle: () => setOpen(value => !value), pause: watching ? pause : undefined,
      interruption, canStart, reconnectMessage,
      label: canStart ? "Site GPS · Start group"
        : reconnecting ? "Reconnecting…" : interruption || disconnected ? "Group sharing off" : invited ? "Group invite" : error ? "Check group"
        : !watching ? (me?.sharing ? "Group · Shared recently" : "Group · Sharing off")
        : me?.sharing ? "Sharing · " + label : "Waiting for GPS",
    } : undefined,
    trigger: reconnecting ? "Reconnecting…" : disconnected ? "Group offline" : invited ? "Join" : error ? "Check group" : watching ? (me?.sharing ? "Sharing" : "Finding GPS")
      : me?.status === "joined" && !alone ? "Group · " + (joined.length + 1) : "Group",
  };
}

type Model = ReturnType<typeof usePreviewGroup>;

export function GroupButton({ group }: { group: Model }) {
  if (!group.visible) return null;
  return <Button variant="ghost" size="sm" className="h-11 shrink-0 gap-1 px-2"
    data-testid="preview-session-manage" onPress={() => group.setOpen(true)} aria-label={`${group.trigger} · Manage group session`}
    tone={group.session ? "accent" : "neutral"}>
    <Group aria-hidden="true" className="h-4 w-4" />{group.trigger}
  </Button>;
}

export function GroupDialog({ group, candidates = [], isPrivateChat, title, stoppedSite, fullscreen }: {
  group: Model;
  fullscreen: boolean;
  candidates?: readonly PreviewSessionCandidate[];
  isPrivateChat?: boolean;
  title: string;
  stoppedSite: LocationSiteMeta | null;
}) {
  const { others, me, joined, owner, session, pending, watching, invited, activities, activity, act } = group;
  const organizer = others.find(m => m.userId === session?.organizerUserId);
  const close = () => group.setOpen(false);
  const left = me?.status === "declined" || me?.status === "left";
  const chooseSharing = !watching && !group.alone;
  // The controller can still have this device’s last fix for up to eight
  // seconds after a disconnect. It cannot tell us which device sent it.
  const recentlyShared = chooseSharing && me?.sharing;
  const heading = invited && !group.disconnected ? (organizer?.name ?? "Someone") + " invited you"
    : session || group.disconnected ? "Group session" : "Start a group session";
  const share = () => {
    if (!session) return;
    act({ op: "share", sessionId: session.sessionId });
    close();
  };
  if (!group.visible || !group.open) return null;
  const controls = group.disconnected
    ? <p role="status">{group.reconnectMessage ?? group.error ?? "Group offline. Sharing is off."}</p>
    : <>
      {!session && <PreviewSessionAudience candidates={candidates} isPrivateChat={isPrivateChat} pending={pending}
        startFailed={!!group.error} onInvite={inviteeUserIds => act({ op: "invite", inviteeUserIds })} />}
      {session && invited && pending && <p role="status" data-testid="preview-session-responding">
        {group.declining ? "Declining invitation…" : "Joining group…"}
      </p>}
      {session && invited && !pending && <>
        <p>Join to see the group on this site. You choose separately whether to share your location.</p>
        <div className="flex gap-2">
          <Button className="flex-1" data-testid="preview-session-decline"
            onPress={() => act({ op: "decline", sessionId: session.sessionId })}>Decline</Button>
          <Button className="flex-1" data-testid="preview-session-join" variant="primary"
            onPress={() => act({ op: "join", sessionId: session.sessionId })}>Join group</Button>
        </div>
      </>}
      {session && left && <p>You’re outside the group. The organizer can invite you again.</p>}
      {session && me?.status === "joined" && <>
        {others.length > 0 && <ul role="list" aria-label="Other participants" className="flex shrink-0 flex-col gap-1.5">
          {others.map(person => <li key={person.userId} className="flex items-center gap-2">
            {group.checked && person.status === "joined" && <ParticipantAvatar key={session.sessionId} projectId={group.projectId}
              viewerId={me.userId} userId={person.userId} name={person.name} />}
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{person.name}</div>
              {owner && (person.status === "declined" || person.status === "left") &&
                <span className="text-xs text-secondary-600 dark:text-secondary-300">{person.status === "left" ? "Left" : "Declined"}</span>}
            </div>
            {owner && (person.status === "declined" || person.status === "left")
              ? <Button size="sm" isDisabled={pending} onPress={() => act({ op: "reinvite", sessionId: session.sessionId, inviteeUserIds: [person.userId] })}>
                Invite again</Button>
              : <span className="text-secondary-600 dark:text-secondary-300">{person.sharing ? "Sharing location"
                : person.status === "invited" ? "Invited" : person.status === "joined" ? "Joined" : "Away"}</span>}
          </li>)}
        </ul>}
        {activities.length > 0 && <label className="flex items-center justify-between gap-3">
          <span className="shrink-0">My activity</span>
          <Select native={fullscreen} size="sm" aria-label="My activity" value={activity} onChange={e => group.choose(e.currentTarget.value)}>
            {activities.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </Select>
        </label>}
        {group.alone && <p>{others.some(person => person.status === "invited")
          ? "Sharing is off. Waiting for someone to join." : ALONE}</p>}
        {recentlyShared && <p>Your last location is still visible to the group. Sharing here replaces sharing on any other device.</p>}
        {!watching && stoppedSite && <>
          <p>GPS is off for this site. Sharing with the group is a separate step.</p>
          <Button isDisabled={pending} variant="primary" data-testid="preview-session-allow-gps"
            onPress={() => setLocationStopped(stoppedSite, false)}>Allow GPS for this site</Button>
        </>}
        {chooseSharing && !stoppedSite && <>
          <p>{!recentlyShared && "If you share, this site and the group see your live location while the site is open. "}
            Sharing resumes automatically when you reconnect.</p>
          <Button isDisabled={pending} variant="primary" data-testid="preview-session-share" onPress={share}>
            {recentlyShared ? "Share from this device" : others.length === 1 ? "Share location with " + joined[0].name : "Share location with group"}
          </Button>
        </>}
        {chooseSharing && <Button isDisabled={pending} data-testid="preview-session-private" variant="secondary" onPress={group.view}>
          {recentlyShared ? "View group" : "View group privately"}
        </Button>}
        <Button variant="ghost" tone="danger" data-testid="preview-session-exit" isDisabled={pending} onPress={() => {
          act({ op: owner ? "end" : "leave", sessionId: session.sessionId });
          close();
        }}>{owner ? "End session" : "Leave group"}</Button>
      </>}
      {group.reconnectMessage && <p role="status">{group.reconnectMessage}</p>}
      {group.error && <p role="status">{group.error}</p>}
  </>;
  // Navigation is already a modal surface. Keep controls in its tab order,
  // avoiding a second focus scope outside the inert boundary on iOS.
  if (fullscreen) return <div className="absolute inset-0 z-40 flex justify-center p-2"
    onPointerDown={event => { if (event.target === event.currentTarget) close(); }}>
    <section aria-label={heading} data-testid="preview-session-disclosure"
      className="flex h-fit max-h-full w-full max-w-sm flex-col gap-3 overflow-y-auto rounded-2xl border border-black/10 bg-white p-4 text-sm shadow-lg dark:border-white/10 dark:bg-[var(--color-studio-dark-canvas)]">
      {controls}
      {!(group.viewing && chooseSharing && !group.disconnected) && <Button variant="secondary" onPress={close}>Done</Button>}
    </section>
  </div>;
  return <StudioDialogModal isOpen onOpenChange={open => { if (!open) close(); }} isDismissable
    dialogAriaLabel={heading} data-testid="preview-session-dialog">
    <StudioDialogHeader title={heading} description={title} onClose={close} closeLabel="Close" />
    <StudioDialogBody className="flex max-h-[66dvh] flex-col gap-3 overflow-y-auto pb-5 text-sm">
      {/* Keep Pause mounted when a connection change replaces the roster during a press.
          Fullscreen already keeps it in the navigation bar. */}
      {watching && <Button data-testid="preview-session-pause-dialog" onPress={group.pause}>Pause sharing</Button>}
      {controls}
    </StudioDialogBody>
  </StudioDialogModal>;
}
