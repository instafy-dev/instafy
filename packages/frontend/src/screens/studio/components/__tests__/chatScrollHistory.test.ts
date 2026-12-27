import { describe, expect, it } from "vitest";
import { getStudioVisitKey } from "../../../../navigation/studioVisit";
import { chatScrollSnapshotKey, resolveChatScrollHistoryVisit } from "../chatScrollHistory";

const input = {
  canReadHistory: true,
  location: { key: "first-entry", search: "?projectId=project-a&conversationId=chat-a&panel=chat" },
  userId: "user-a", projectId: "project-a", conversationsProjectKey: "project-a",
  conversationId: "chat-a", conversationControllerId: "remote-a",
};

describe("chat history visit identity", () => {
  it("waits for space access before targeting a message on a matching chat link", () => {
    const location = { ...input.location, search: input.location.search + "&messageId=old-message" };
    expect(resolveChatScrollHistoryVisit({ ...input, location, canReadHistory: false })).toBeNull();
    expect(resolveChatScrollHistoryVisit({ ...input, location })?.messageId).toBe("old-message");
  });

  it("distinguishes a reply notice from a tab and gives an explicit message priority", () => {
    const location = { ...input.location, state: { instafyResumeChat: "reply" } };
    expect(resolveChatScrollHistoryVisit({ ...input, location })?.resume).toBe("reply");
    expect(resolveChatScrollHistoryVisit({ ...input,
      location: { ...location, search: location.search + "&messageId=exact" },
    })?.resume).toBe(false);
  });

  it("resumes the chat behind the mobile history drawer unless targeting a message", () => {
    const search = input.location.search + "&workspaceTab=history";
    const visit = (suffix: string) => resolveChatScrollHistoryVisit({ ...input,
      location: { key: "history", search: search + suffix },
    });
    expect(visit("")?.resume).toBe(true);
    expect(visit("&messageId=old-message")?.resume).toBe(false);
  });

  it("keeps the exact message in the matched visit and isolates it from the latest transcript", () => {
    const target = resolveChatScrollHistoryVisit({ ...input, location: { ...input.location, search: `${input.location.search}&messageId=old-message` } });
    expect(target?.messageId).toBe("old-message");
    expect(chatScrollSnapshotKey(target)).not.toBe(chatScrollSnapshotKey(resolveChatScrollHistoryVisit(input)));
    expect(resolveChatScrollHistoryVisit({ ...input, projectId: "other", location: { ...input.location, search: `${input.location.search}&messageId=old-message` } })).toBeNull();
  });
  it("keeps canonical replacements in one visit without conflating later pushes", () => {
    const original = resolveChatScrollHistoryVisit(input)!;
    const replaced = resolveChatScrollHistoryVisit({ ...input,
      location: { ...input.location, key: "replacement-key", state: { instafyVisitKey: "first-entry", preserved: true } },
    })!;
    expect(chatScrollSnapshotKey(replaced)).toBe(chatScrollSnapshotKey(original));
    expect(chatScrollSnapshotKey(resolveChatScrollHistoryVisit({ ...input,
      location: { ...input.location, key: "second-entry" },
    }))).not.toBe(chatScrollSnapshotKey(original));
    expect(getStudioVisitKey({ key: "router-key", state: { instafyVisitKey: " " } })).toBe("router-key");
  });

  it("prefers the explicit controller conversation identity over a stale local alias", () => {
    expect(resolveChatScrollHistoryVisit({ ...input,
      location: { ...input.location, search: "?projectId=project-a&conversationId=old-local&conversationControllerId=remote-a" },
    })?.conversationId).toBe("chat-a");
    expect(resolveChatScrollHistoryVisit({ ...input,
      location: { ...input.location, search: "?projectId=project-a&conversationId=chat-a&conversationControllerId=remote-b" },
    })).toBeNull();
  });

  it.each([
    { userId: null },
    { projectId: null },
    { conversationId: null },
    { conversationsProjectKey: "previous-project" },
    { location: { key: "new", search: "" } },
    { location: { key: "new", search: "?projectId=project-a" } },
    { location: { key: "new", search: "?projectId=project-b&conversationId=chat-a" } },
    { location: { key: "new", search: "?projectId=project-a&conversationId=chat-b" } },
    { location: { key: "new", search: "?projectId=project-a&conversationId=chat-a&panel=settings" } },
    { location: { key: "new", search: "?projectId=project-a&conversationId=chat-a&jobId=job-a" } },
  ])("does not adopt geometry while route/data identity is unresolved: %j", (override) => {
    expect(resolveChatScrollHistoryVisit({ ...input, ...override })).toBeNull();
  });

  it("isolates a matching job transcript from its parent chat and rejects a different job", () => {
    const location = { ...input.location, search: `${input.location.search}&jobId=job-a` };
    const job = resolveChatScrollHistoryVisit({ ...input, location,
      jobThread: { conversationId: "chat-a", jobId: "job-a" },
    });
    expect(job?.jobId).toBe("job-a");
    expect(chatScrollSnapshotKey(job)).not.toBe(chatScrollSnapshotKey(resolveChatScrollHistoryVisit(input)));
    expect(resolveChatScrollHistoryVisit({ ...input, location,
      jobThread: { conversationId: "chat-a", jobId: "job-b" },
    })).toBeNull();
    expect(resolveChatScrollHistoryVisit({ ...input, location,
      jobThread: { conversationId: "chat-b", jobId: "job-a" },
    })).toBeNull();
  });
});
