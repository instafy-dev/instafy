import { describe, expect, it } from "vitest";
import type { ControllerProjectMember } from "../../../../sdk/instafy";
import { mergeMentionableMembers, previewSessionCandidates } from "../mentionableMembers";

function member(userId: string, fullName: string): ControllerProjectMember {
  return { userId, fullName, email: `${userId}@example.test` } as ControllerProjectMember;
}

describe("mergeMentionableMembers", () => {
  it("only offers current chat participants for a private session and no recipients to viewers", () => {
    const members = [member("a", "Ada"), member("b", "Kim")];
    const participants = [{ userId: "b" }, { userId: "departed" }];
    expect(previewSessionCandidates(members, participants, "private", true)).toEqual([{ userId: "b", name: "Kim" }]);
    expect(previewSessionCandidates(members, participants, "public", true)).toHaveLength(2);
    expect(previewSessionCandidates(members, [], undefined, true)).toEqual([]);
    expect(previewSessionCandidates(members, participants, "public", false)).toEqual([]);
  });

  it("counts an org teammate even when the project itself lists only the viewer", () => {
    // The gate's "turn the assistant off" caption keys on this set, so an
    // org-shared space with one extra org member has teammates.
    const result = mergeMentionableMembers({
      orgMembers: [member("me", "Me"), member("org-1", "Ada")],
      projectMembers: [member("me", "Me")],
      currentUserId: "me",
    });
    expect(result.map((entry) => entry.userId)).toEqual(["org-1"]);
    expect(result.length > 0).toBe(true);
  });

  // A guest of one space can't read the org's members, and the project lists
  // only its guests: @ offered them no one but Octo.
  it("offers a guest the people in the chat, by the names the chat gives them", () => {
    const inChat = { addedBy: null, createdAt: "2026-12-24T00:00:00Z" };
    const result = mergeMentionableMembers({
      orgMembers: null,
      projectMembers: [member("guest", "Guest")],
      participants: [
        { ...inChat, userId: "owner", role: "owner" },
        { ...inChat, userId: "guest", role: "member", displayName: "Guest" },
        { ...inChat, userId: "olive", role: "member", displayName: "Olive" },
      ],
      currentUserId: "guest",
    });
    expect(result.map(({ userId, fullName }) => [userId, fullName])).toEqual([["olive", "Olive"], ["owner", "Owner"]]);
  });

  it("keeps what the directory knows of someone who is in the chat too", () => {
    const result = mergeMentionableMembers({
      orgMembers: [member("a", "Ada")],
      projectMembers: [],
      participants: [{ userId: "a", role: "member", addedBy: null, createdAt: "2026-12-24T00:00:00Z" }],
      currentUserId: "me",
    });
    expect(result).toEqual([member("a", "Ada")]);
  });

  it("yields nobody when the viewer is the only member anywhere", () => {
    const result = mergeMentionableMembers({
      orgMembers: [member("me", "Me")],
      projectMembers: [member("me", "Me")],
      currentUserId: "me",
    });
    expect(result).toEqual([]);
  });

  it("de-duplicates across org and project and sorts by name", () => {
    const result = mergeMentionableMembers({
      orgMembers: [member("b", "Zed"), member("a", "Ada")],
      projectMembers: [member("a", "Ada"), member("c", "Mia"), { userId: " " } as ControllerProjectMember],
      currentUserId: null,
    });
    expect(result.map((entry) => entry.fullName)).toEqual(["Ada", "Mia", "Zed"]);
  });
});
