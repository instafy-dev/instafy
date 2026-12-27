import type { ControllerConversationParticipant, ControllerProjectMember } from "../../../sdk/instafy";
import { resolveParticipantLabel } from "./chatHumanLabels";

/**
 * The people a chat can mention: org members, project members and the people
 * in the chat merged, de-duplicated by user id, without the viewer, sorted by
 * name. A guest of one space can't read the org's members, and the project
 * lists only its guests: without the people in the chat, a guest could not
 * mention its owner. ChatPanel reads it for @-mentions and for whether the
 * space has teammates at all (the gate's "turn the assistant off" caption),
 * so both agree.
 */
export function mergeMentionableMembers({
  orgMembers,
  projectMembers,
  participants,
  currentUserId,
}: {
  orgMembers: readonly ControllerProjectMember[] | null | undefined;
  projectMembers: readonly ControllerProjectMember[] | null | undefined;
  participants?: readonly ControllerConversationParticipant[] | null;
  currentUserId: string | null;
}): ControllerProjectMember[] {
  const merged: ControllerProjectMember[] = [
    ...(orgMembers ?? []),
    ...(projectMembers ?? []),
    ...(participants ?? []).map((person) => ({ ...person, fullName: resolveParticipantLabel(person) })),
  ];
  const result: ControllerProjectMember[] = [];
  const seen = new Set<string>();
  for (const member of merged) {
    const userId = typeof member.userId === "string" ? member.userId.trim() : "";
    if (!userId || userId === currentUserId || seen.has(userId)) {
      continue;
    }
    seen.add(userId);
    result.push(member);
  }
  result.sort((a, b) => {
    const labelA = `${a.fullName ?? ""} ${a.email ?? ""}`.trim().toLowerCase();
    const labelB = `${b.fullName ?? ""} ${b.email ?? ""}`.trim().toLowerCase();
    return labelA.localeCompare(labelB);
  });
  return result;
}

/** A session invitation never adds anybody to a private conversation. */
export function previewSessionCandidates(
  members: readonly ControllerProjectMember[],
  participants: readonly { userId: string }[],
  visibility: string | null | undefined,
  canInvite: boolean,
) {
  if (!canInvite) return [];
  const allowed = visibility === "public" ? null : new Set(participants.map(person => person.userId));
  return members.flatMap(member => {
    const userId = member.userId?.trim();
    if (!userId || (allowed && !allowed.has(userId))) return [];
    return [{ userId, name: member.fullName?.trim() || member.email?.trim() || "Teammate" }];
  });
}
