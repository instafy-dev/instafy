import { describe, expect, it } from "vitest";
import { mapControllerMessageToChat } from "../../../../conversations/conversationMessageUtils";
import type { ChatMessage } from "../../types";
import { skillSetupProgress } from "../skillSetupProgress";

const user = (content: string): ChatMessage => ({ id: "1", role: "user", content, timestamp: 1 });
const agent = (metadata: ChatMessage["metadata"]): ChatMessage => ({
  id: "2", role: "assistant", content: "Added Writer.", timestamp: 2, metadata: { source: "agent", ...metadata },
});
const opener = user("/skills import ./writer --start");
const receipt = (setupRequested?: boolean, skills = [{ name: "writer" }]) => agent({
  kind: "update", outcome: "in_progress", details: { kind: "skills/import", setupRequested, skills },
});

describe("skill setup progress on a live turn", () => {
  it("distinguishes plain imports and setup even when only the job is loaded", () => {
    expect(skillSetupProgress([receipt(true)])).toBe("Setting up Writer…");
    expect(skillSetupProgress([receipt()])).toBeNull();
    expect(skillSetupProgress([user("/skills import ./writer"), receipt()])).toBeNull();
    expect(skillSetupProgress([opener, receipt()])).toBe("Setting up Writer…");
    expect(skillSetupProgress([user("/skill start writer")])).toBe("Setting up skill…");
  });

  it("keeps progress visible while a confirmed draft still shows the original request", () => {
    const message = { ...user("Open my document"), metadata: { dispatchContent: opener.content + " --request\nOpen my document" } };
    expect(skillSetupProgress([message])).toBe("Adding skills…");
    expect(skillSetupProgress([message, receipt(true)])).toBe("Setting up Writer…");
  });

  it.each(["prompt_metadata", "promptMetadata"])(
    "keeps the question and progress before the import receipt after reloading %s", key => {
      const displayContent = "Open my document";
      const dispatchContent = "/skills import ./writer --name writer --start --request\n" + displayContent;
      const restored = mapControllerMessageToChat({
        id: "1", role: "user", projectId: "project", conversationId: "chat", sessionId: null,
        promptId: "prompt", runId: "run", createdAt: "2026-01-01T00:00:00Z", content: dispatchContent,
        metadata: { [key]: { displayContent, dispatchContent } },
      });
      expect(restored.content).toBe(displayContent);
      expect(skillSetupProgress([restored])).toBe("Adding skills…");
      expect(skillSetupProgress([restored, receipt(true)])).toBe("Setting up Writer…");
      expect(skillSetupProgress([restored, user("Write a draft")])).toBeNull();
    },
  );

  it("uses only a bounded slug or a count from the runtime", () => {
    expect(skillSetupProgress([receipt(true, [{ name: "../secret" }])])).toBe("Setting up skill…");
    expect(skillSetupProgress([receipt(true, [{ name: "a" }, { name: "b" }])])).toBe("Setting up 2 tools…");
    expect(skillSetupProgress([agent({ details: { kind: "skills/import", setupRequested: true } })])).toBeNull();
  });

  it("drops the setup on a reply, failure, cancellation or another turn, even before presence catches up", () => {
    for (const end of [
      agent({ outcome: "success" }), agent({ outcome: "failure" }),
      agent({ source: "controller", kind: "run_cancellation" }), user("Write a draft"),
    ]) {
      expect(skillSetupProgress([opener, receipt(true), end])).toBeNull();
    }
  });
});
