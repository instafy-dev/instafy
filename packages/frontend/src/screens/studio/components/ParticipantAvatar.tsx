import { useEffect, useState } from "react";
import { HumanAvatar } from "../../../components/HumanAvatar";
import { useAppForeground } from "../../../mobile/appForeground";
import { fetchHumanProfile } from "../../../profile/humanProfileService";
import { normalizeIdentityImageSrc } from "../../../utils/identityImageSrc";
import { useFollowAccount } from "./previewHost/followStore";

type Member = { projectId: string; userId: string; name: string };

/** Mount only in an open, verified roster. No profile data goes into session state or site messages. */
export function ParticipantAvatar({ viewerId, ...member }: Member & { viewerId: string }) {
  const account = useFollowAccount();
  const foreground = useAppForeground();
  if (!foreground || !account || account !== viewerId) return null;
  // Changing accounts, spaces or people must drop the old photo during render.
  return <RosterPhoto key={JSON.stringify([account, member.projectId, member.userId])} {...member} />;
}

function RosterPhoto({ projectId, userId, name }: Member) {
  const [photo, setPhoto] = useState<string | null>(null);
  useEffect(() => {
    const request = new AbortController();
    void fetchHumanProfile({ projectId, userId, accessToken: null, signal: request.signal }).then(profile => {
      if (!request.signal.aborted) setPhoto(normalizeIdentityImageSrc(profile.avatarUrl));
    }).catch(() => { /* Keep initials when a profile is unavailable or access was lost. */ });
    return () => request.abort();
  }, [projectId, userId]);

  return <span className="shrink-0 leading-none" onErrorCapture={() => setPhoto(null)}>
    <HumanAvatar userId={userId} displayName={name} avatarUrl={photo} className="h-7 w-7 text-xs" />
  </span>;
}
