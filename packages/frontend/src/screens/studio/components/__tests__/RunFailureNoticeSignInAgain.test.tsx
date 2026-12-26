// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Registers the application's turn engines, as the application does at startup.
import "../../../../features/applicationFrontendFeatureComposition";
import {
  resolveRunFailurePresentation,
  type TurnEngineTurnOwner,
} from "../../../../conversations/runFailurePresentation";
import {
  resetViewerConnectionsForTests,
  setViewerConnections,
} from "../../../../conversations/aiSignIns";
import { setClaudeCodeLoginsLoaderForTests } from "../../../../features/claudeCode/claudeCodeLoginsStore";
import type { ControllerCredentialListItem } from "../../../../services/runtimeController/credentials";
import type { ChatMessage } from "../../types";
import { resolveCopyableMessageContent } from "../chatTranscriptCopy";
import {
  RunFailureMessageBody,
  RunFailureRetryProvider,
  type RunFailureRetryContextValue,
} from "../RunFailureNotice";

// A turn the AI refused for its sign-in says "Your AI connection needs you to
// sign in again." With several sign-ins that does not say which: Manage AI
// lists them all alike, and signing in again on a healthy one changes nothing.
// The failure carries the sign-in the turn ran on (`aiSignIn`), so its owner
// reads that one's name (docs/Local-Engine-Turns.md D51). Nobody else does.

const WORK = "8d0c4f5e-1a2b-4c3d-8e9f-0a1b2c3d4e01";
const PERSONAL = "8d0c4f5e-1a2b-4c3d-8e9f-0a1b2c3d4e02";
const STUDIO_LOGIN = { id: "0b8e5d27-91a4-4f6c-b3d2-5e7a9c1f4e02", label: "Studio", createdAt: "2026-11-02T09:00:00Z" };
// What Codex stores when the proxy could not renew or use the sign-in.
const REFRESH_424 =
  "unexpected status 424 Failed Dependency: Upstream credentials could not be refreshed., url: http://proxy:8789/v1/responses";
const REFUSED_401 =
  "unexpected status 401 Unauthorized: The upstream provider rejected authentication., url: http://proxy:8789/v1/responses";
const QUOTA_402 =
  "unexpected status 402 Payment Required: The upstream provider has no available quota., url: http://proxy:8789/v1/responses";
const GENERIC = "Your AI connection needs you to sign in again.";
const TEAMMATE_SENTENCE = "The AI for this turn couldn't answer. The sender can check their connection.";

function connection(id: string, label: string, overrides: Partial<ControllerCredentialListItem> = {}): ControllerCredentialListItem {
  return {
    id, kind: "codex_auth_json", label, isDefault: false, metadata: null,
    lastUsedAt: null, revokedAt: null, createdAt: "", updatedAt: "",
    ...overrides,
  } as ControllerCredentialListItem;
}

function failure(metadata: Record<string, unknown> = {}, content = REFRESH_424): ChatMessage {
  return {
    id: "failure-1",
    role: "assistant",
    authorId: null,
    content,
    timestamp: 2,
    files: null,
    messageType: "error",
    metadata: {
      source: "agent",
      outcome: "failed",
      messageType: "error",
      jobId: "job-1",
      aiAccessMode: "byoc",
      agent: { handle: "reviewer", displayName: "Reviewer" },
      aiSignIn: { credentialId: WORK },
      ...metadata,
    },
  };
}

function context(owner: TurnEngineTurnOwner | null): RunFailureRetryContextValue {
  return {
    pendingRetryKey: null,
    requestRetry: vi.fn(),
    autoRetryingKey: null,
    isRetrySuperseded: () => false,
    onConnectAi: vi.fn(),
    turnEngineOwnerOf: () => owner,
  };
}

const VIEWER = { isViewer: true, name: "Ada" };
const TEAMMATE = { isViewer: false, name: "Ada" };

async function flush() {
  for (let index = 0; index < 6; index += 1) {
    await Promise.resolve();
  }
}

describe("a failure on a sign-in to make again", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetViewerConnectionsForTests();
    setViewerConnections("user-1", [connection(WORK, "Work ChatGPT"), connection(PERSONAL, "Personal")]);
    setClaudeCodeLoginsLoaderForTests(async () => ({ success: true, logins: [] }));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetViewerConnectionsForTests();
    setClaudeCodeLoginsLoaderForTests(null);
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render(message: ChatMessage, owner: TurnEngineTurnOwner | null) {
    const presentation = resolveRunFailurePresentation({ metadata: message.metadata, content: message.content, assumeFailed: true });
    await act(async () => {
      root.render(
        <RunFailureRetryProvider value={context(owner)}>
          <RunFailureMessageBody message={message} presentation={presentation!} />
        </RunFailureRetryProvider>,
      );
      await flush();
    });
  }

  const sentence = () => container.querySelector('[data-testid="run-failure-body"] p')?.textContent ?? "";
  const query = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);

  it.each([
    ["could not be renewed", REFRESH_424],
    ["was refused", REFUSED_401],
  ])("tells its owner which of their sign-ins to make again when it %s", async (_case, content) => {
    await render(failure({}, content), VIEWER);
    expect(sentence()).toBe("Work ChatGPT needs you to sign in again.");
    // The actions and the raw text behind Details stay as they were.
    expect(query("run-failure-manage-ai")).not.toBeNull();
    expect(query("run-failure-retry")).not.toBeNull();
    await act(async () => (query("run-failure-details-toggle") as HTMLButtonElement).click());
    expect(query("run-failure-details")?.textContent).toContain("unexpected status");

    await render(failure({ aiSignIn: { credentialId: PERSONAL, backup: true } }, content), VIEWER);
    expect(sentence()).toBe("Personal needs you to sign in again.");
  });

  it("keeps the plain sentence for an owner with one sign-in, which needs no name", async () => {
    setViewerConnections("user-1", [connection(WORK, "Work ChatGPT")]);
    await render(failure(), VIEWER);
    expect(sentence()).toBe(GENERIC);
    expect(query("run-failure-manage-ai")).not.toBeNull();
  });

  it("counts a Claude Code login as another sign-in", async () => {
    setViewerConnections("user-1", [connection(WORK, "Work ChatGPT")]);
    setClaudeCodeLoginsLoaderForTests(async () => ({ success: true, logins: [STUDIO_LOGIN] }));
    await render(failure(), VIEWER);
    expect(sentence()).toBe("Work ChatGPT needs you to sign in again.");
  });

  it("never names it to a teammate, or when the chat cannot tell whose turn it was", async () => {
    for (const owner of [TEAMMATE, null]) {
      await render(failure(), owner);
      expect(sentence()).toBe(TEAMMATE_SENTENCE);
      expect(container.textContent).not.toMatch(/Work ChatGPT|Personal|Manage AI|Details/);
    }
  });

  it.each([
    ["no sign-in", { aiSignIn: undefined }],
    ["one that is not the viewer's", { aiSignIn: { credentialId: "8d0c4f5e-1a2b-4c3d-8e9f-0a1b2c3d4e99" } }],
    ["a Claude Code login", { aiSignIn: { claudeCodeLoginId: STUDIO_LOGIN.id } }],
  ])("keeps the plain sentence when the failure names %s", async (_case, metadata) => {
    setClaudeCodeLoginsLoaderForTests(async () => ({ success: true, logins: [STUDIO_LOGIN] }));
    await render(failure(metadata), VIEWER);
    expect(sentence()).toBe(GENERIC);
  });

  // Sign in again replaces the row: the old one is retired and a new one takes
  // its name. The old failure must not send the person to the healthy row.
  it("keeps the plain sentence once the sign-in was removed or replaced", async () => {
    const replaced = "8d0c4f5e-1a2b-4c3d-8e9f-0a1b2c3d4e03";
    setViewerConnections("user-1", [
      connection(WORK, "Work ChatGPT", { revokedAt: "2026-12-01T00:00:00Z" }),
      connection(replaced, "Work ChatGPT"),
      connection(PERSONAL, "Personal"),
    ]);
    await render(failure(), VIEWER);
    expect(sentence()).toBe(GENERIC);
  });

  it("keeps the plain sentence when the sign-in's name would not read plainly in a failure", async () => {
    setViewerConnections("user-1", [connection(WORK, "Codex on this computer"), connection(PERSONAL, "Personal")]);
    await render(failure(), VIEWER);
    expect(sentence()).toBe(GENERIC);
  });

  it("names no sign-in on Instafy AI, or for a limit", async () => {
    await render(failure({ aiAccessMode: "managed" }), VIEWER);
    expect(sentence()).toBe("Instafy AI isn't answering right now.");
    await render(failure({}, QUOTA_402), VIEWER);
    expect(sentence()).toBe("Your AI account has reached its limit.");
  });

  it("carries the same sentence into a copy of the chat, for its owner alone", () => {
    const message = failure();
    expect(resolveCopyableMessageContent(message, { turnEngineOwnerOf: () => VIEWER })).toBe(
      "Work ChatGPT needs you to sign in again.",
    );
    expect(resolveCopyableMessageContent(message, { turnEngineOwnerOf: () => TEAMMATE })).toBe(TEAMMATE_SENTENCE);
    expect(resolveCopyableMessageContent(message)).toBe(TEAMMATE_SENTENCE);
  });
});
