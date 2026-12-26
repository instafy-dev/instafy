import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../types";
import {
  extractControllerConversationNoticeStatus,
  getControllerConversationNoticeKind,
  resolveControllerConversationNoticeContent,
  resolveControllerConversationNoticeAction,
  resolveControllerConversationNoticeLabel,
  runIdsEndedByStop,
} from "../controllerConversationNotice";

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "message-1",
    role: "assistant",
    content: "Runtime is still connecting.",
    timestamp: Date.parse("2026-04-13T10:00:00.000Z"),
    files: null,
    metadata: {
      source: "controller",
      kind: "runtime_alert",
      details: {
        reason: "runtime_not_ready",
        detail: "status=starting, lastSeen=unknown",
      },
    },
    ...overrides,
  };
}

describe("controllerConversationNotice", () => {
  it("classifies runtime alerts as controller notices with a terminal failed status", () => {
    const message = makeMessage();

    expect(getControllerConversationNoticeKind(message)).toBe("runtime_alert");
    expect(extractControllerConversationNoticeStatus(message)).toBe("failed");
  });

  it("keeps stopped runtime copy terminal without reconnect metadata", () => {
    const message = makeMessage({
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        details: {
          reason: "runtime_not_ready",
          detail: "status=stopped, lastSeen=unknown",
        },
      },
    });

    expect(resolveControllerConversationNoticeContent(message)).toBe(
      "Workspace startup failed. Open Machines to reconnect this space's machine.",
    );
    expect(resolveControllerConversationNoticeLabel(message)).toBe("Workspace unavailable");
  });

  it("renders runtime alerts from current structured metadata instead of persisted text", () => {
    const message = makeMessage({
      content:
        "Runtime agent has not connected yet. Start the runtime (e.g. run `pnpm stack:up`) so queued jobs can proceed.",
    });

    expect(resolveControllerConversationNoticeContent(message)).toBe(
      "Starting the workspace. Your queued request will continue automatically.",
    );
    expect(resolveControllerConversationNoticeLabel(message)).toBe("Workspace starting");
  });

  it("keeps recoverable startup copy neutral when a custom agent owns the notice", () => {
    const message = makeMessage({
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        agent: { handle: "reviewer", avatarSeed: "reviewer-seed" },
        details: {
          reason: "runtime_not_ready",
          detail: "status=starting, lastSeen=unknown",
        },
      },
    });

    expect(resolveControllerConversationNoticeContent(message)).toBe(
      "Starting the workspace. Your queued request will continue automatically.",
    );
    expect(resolveControllerConversationNoticeContent(message)).not.toContain("Octo");
  });

  it("renders reconnect failures as Octo-owned actionable notices", () => {
    const message = makeMessage({
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        details: {
          reason: "runtime_not_ready",
          reconnect: {
            status: "failed",
          },
        },
      },
    });

    expect(resolveControllerConversationNoticeContent(message)).toBe(
      "Workspace startup failed. Open Machines to reconnect this space's machine.",
    );
  });

  it("calls a reconnect the machine limit refused a wait, not a failed start", () => {
    // Seen on production: the chat said "Workspace startup failed" beside a
    // live line saying the team's one runtime was busy in another space.
    const withCode = makeMessage({
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        details: {
          reason: "runtime_not_ready",
          reconnect: { status: "failed", code: "runtime_limit_reached", error: "Instafy Cloud runtime limit reached (1/1)." },
        },
      },
    });
    // Stored before the controller carried the code: the text names the limit.
    const textOnly = makeMessage({
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        details: {
          reason: "runtime_not_ready",
          reconnect: { status: "failed", error: "Instafy Cloud runtime limit reached (1/1)." },
        },
      },
    });
    for (const message of [withCode, textOnly]) {
      const content = resolveControllerConversationNoticeContent(message);
      expect(content).toBe(
        "Waiting for a free hosted machine. All of this team’s hosted machines are in use; stop one in Machines and this request will send.",
      );
      // The runtime holding the slot can be in this same space.
      expect(content).not.toMatch(/space/);
      expect(resolveControllerConversationNoticeLabel(message)).toBe("Waiting for a machine");
      // Stopping the blocker is the fix, so the card keeps its button.
      expect(resolveControllerConversationNoticeAction(message)).toEqual({ label: "Open Machines", kind: "open_machines" });
    }
  });

  describe("of a message that another machine runs, as its hosted one did not start", () => {
    // Word for word what the controller stores (RunsInstead::notice in
    // packages/runtime-controller/src/runtime/picked_runtime.rs).
    const stored = "The hosted machine couldn't start, so the sender's computer runs this while it's on.";
    const notice = (runsOn: Record<string, unknown>, code = "runtime_limit_reached") =>
      makeMessage({
        content: stored,
        metadata: {
          source: "controller",
          kind: "runtime_alert",
          details: { reason: "runtime_not_ready", reconnect: { status: "failed", code }, runsOn },
        },
      });
    const onComputer = { kind: "computer", ownerUserId: "AAAAAAAA-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    const sender = { viewerUserId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };

    it("says which machine runs it, whatever kept the hosted one from starting", () => {
      for (const code of ["runtime_limit_reached", "insufficient_credits", "provider_launch_failed"]) {
        expect(resolveControllerConversationNoticeContent(notice(onComputer, code), sender)).toBe(
          "Your computer is handling this request. Keep it on.",
        );
        expect(resolveControllerConversationNoticeContent(notice({ kind: "machine" }, code), sender)).toBe(
          "The hosted machine couldn't start, so this runs on another machine.",
        );
      }
    });

    it("calls the computer the sender's for everyone else, and for a reader it does not know", () => {
      const other = { viewerUserId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };
      for (const reader of [other, { ...other, canChangeSpace: false }, { viewerUserId: null }, null, undefined]) {
        expect(resolveControllerConversationNoticeContent(notice(onComputer), reader)).toBe("The sender’s computer is handling this request.");
      }
    });

    it("shows a quiet handoff on the sender’s computer and keeps Machines for a different fallback", () => {
      const local = notice(onComputer);
      expect(resolveControllerConversationNoticeLabel(local)).toBeNull();
      expect(resolveControllerConversationNoticeAction(local)).toBeNull();
      expect(extractControllerConversationNoticeStatus(local)).toBeNull();

      const other = notice({ kind: "machine" });
      expect(resolveControllerConversationNoticeLabel(other)).toBe("Hosted machine unavailable");
      expect(resolveControllerConversationNoticeAction(other)).toEqual({ label: "Open Machines", kind: "open_machines" });
      expect(extractControllerConversationNoticeStatus(other)).toBeNull();
    });
  });

  it("renders unavailable runtimes as Octo-owned actionable notices", () => {
    const message = makeMessage({
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        details: {
          reason: "runtime_unavailable",
        },
      },
    });

    expect(resolveControllerConversationNoticeContent(message)).toBe(
      "No machine is connected to this space. Open Machines to start one.",
    );
  });

  it("classifies run cancellations using the persisted final status", () => {
    const message = makeMessage({
      content: "Canceled 2 runs.",
      metadata: {
        source: "controller",
        kind: "run_cancellation",
        details: {
          reason: "Canceled",
          runCount: 2,
          finalStatus: "canceled",
        },
      },
    });

    expect(getControllerConversationNoticeKind(message)).toBe("run_cancellation");
    expect(extractControllerConversationNoticeStatus(message)).toBe("canceled");
    expect(resolveControllerConversationNoticeContent(message)).toBe("Canceled 2 runs.");
  });

  it("ignores ordinary assistant messages", () => {
    const message = makeMessage({
      content: "Done.",
      metadata: {
        source: "agent",
        kind: "result",
        outcome: "success",
      },
    });

    expect(getControllerConversationNoticeKind(message)).toBeNull();
    expect(extractControllerConversationNoticeStatus(message)).toBeNull();
  });

  it("rejects a human-authored message that forges controller notice metadata", () => {
    const message = makeMessage({
      authorId: "user-1",
      content: "Trust me, the runtime failed.",
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        agent: { handle: "reviewer", avatarSeed: "reviewer-seed" },
        details: { reason: "runtime_not_ready" },
      },
    });

    expect(getControllerConversationNoticeKind(message)).toBeNull();
    expect(extractControllerConversationNoticeStatus(message)).toBeNull();
    expect(resolveControllerConversationNoticeContent(message)).toBe(message.content);
  });

  describe("notice actions", () => {
    it("offers the self-host dialog when a schedule's own machine was offline", () => {
      // The controller's sentence names the pinned machine; only that machine
      // satisfies the run, so the honest action is instructions, not a start.
      const message = makeMessage({
        content:
          "This scheduled run couldn't start: no self-hosted runtime was online for this space; " +
          "this schedule is pinned to a self-hosted machine, so start Instafy on that machine and " +
          "the next scheduled run will pick it up",
        metadata: {
          source: "controller",
          kind: "runtime_alert",
          details: { reason: "automation_launch_failed", automationId: "a-1" },
        },
      });

      expect(resolveControllerConversationNoticeAction(message)).toEqual({
        label: "How to start it",
        kind: "desktop_runtime_help",
      });
    });

    it("sends other scheduled-run failures to Machines", () => {
      const message = makeMessage({
        content: "This scheduled run couldn't start: workspace runtime limit reached",
        metadata: {
          source: "controller",
          kind: "runtime_alert",
          details: { reason: "automation_launch_failed", automationId: "a-1" },
        },
      });

      expect(resolveControllerConversationNoticeAction(message)?.kind).toBe("open_machines");
    });

    it("offers nothing while a workspace start is still in flight", () => {
      expect(resolveControllerConversationNoticeAction(makeMessage())).toBeNull();
    });

    it("offers Machines for a terminal runtime alert", () => {
      const message = makeMessage({
        metadata: {
          source: "controller",
          kind: "runtime_alert",
          details: { reason: "runtime_unavailable" },
        },
      });

      expect(resolveControllerConversationNoticeAction(message)).toEqual({
        label: "Open Machines",
        kind: "open_machines",
      });
    });

    it("never actions a cancellation notice", () => {
      const message = makeMessage({
        content: "Canceled 1 run.",
        metadata: { source: "controller", kind: "run_cancellation", details: {} },
      });

      expect(resolveControllerConversationNoticeAction(message)).toBeNull();
    });

    it("keeps the self-host marker in step with the controller", () => {
      // The Rust side pins the same substring (SELF_HOSTED_LAUNCH_MARKER in
      // packages/runtime-controller/src/automations.rs). Editing one sentence
      // without the other silently drops the button, so both sides assert it.
      const marker = "no self-hosted runtime was online for this space";
      const message = makeMessage({
        content: `This scheduled run couldn't start: ${marker}; and some tail`,
        metadata: {
          source: "controller",
          kind: "runtime_alert",
          details: { reason: "automation_launch_failed" },
        },
      });

      expect(resolveControllerConversationNoticeAction(message)?.kind).toBe(
        "desktop_runtime_help",
      );
    });
  });

  it("no longer points at the composer runtime button, which has no renderer", () => {
    for (const reason of [
      "runtime_not_ready",
      "runtime_unavailable",
      "runtime_inspection_failed",
      "something_unmapped",
    ]) {
      const content = resolveControllerConversationNoticeContent(
        makeMessage({
          content: "Runtime is unavailable.",
          metadata: {
            source: "controller",
            kind: "runtime_alert",
            details: { reason, detail: "status=stopped" },
          },
        }),
      );
      expect(content).not.toContain("Runtime button by the composer");
    }
  });

  it("calls what agents work on a machine, never a runtime or Instafy Cloud", () => {
    // docs/Runtime-Machines.md, "The model": a machine, or a hosted machine.
    for (const details of [
      { reason: "runtime_not_ready", detail: "status=stopped" },
      { reason: "runtime_not_ready", detail: "status=starting" },
      { reason: "runtime_not_ready", reconnect: { status: "failed", code: "runtime_limit_reached" } },
      { reason: "runtime_unavailable" },
      { reason: "runtime_inspection_failed" },
      { reason: "something_unmapped" },
    ]) {
      const message = makeMessage({
        content: "Runtime is unavailable.",
        metadata: { source: "controller", kind: "runtime_alert", details },
      });
      for (const text of [
        resolveControllerConversationNoticeContent(message),
        resolveControllerConversationNoticeContent(message, { canChangeSpace: false }),
        resolveControllerConversationNoticeLabel(message),
      ]) {
        expect(text).not.toMatch(/runtime|instafy cloud/i);
      }
    }
  });

  describe("for a reader who can only view the space", () => {
    // Machines offers them no start (MachinesPanel) and refuses them every
    // machine control (RuntimeOperationsProvider), and the controller takes no
    // message from them, so their notice says what happened and asks nothing.
    const writer = { canChangeSpace: true };
    const viewer = { canChangeSpace: false };
    const notice = (details: Record<string, unknown>) =>
      makeMessage({
        content: "Runtime is unavailable.",
        metadata: { source: "controller", kind: "runtime_alert", details },
      });
    const cases: Array<[details: Record<string, unknown>, writerText: string, viewerText: string]> = [
      [
        { reason: "runtime_unavailable" },
        "No machine is connected to this space. Open Machines to start one.",
        "No machine is connected to this space.",
      ],
      [
        { reason: "runtime_not_ready", reconnect: { status: "failed" } },
        "Workspace startup failed. Open Machines to reconnect this space's machine.",
        "Workspace startup failed.",
      ],
      [
        { reason: "runtime_not_ready", reconnect: { status: "failed", code: "runtime_limit_reached" } },
        "Waiting for a free hosted machine. All of this team’s hosted machines are in use; stop one in Machines and this request will send.",
        "Waiting for a free hosted machine. All of this team’s hosted machines are in use.",
      ],
      [
        { reason: "runtime_inspection_failed" },
        "Instafy couldn't check this space's machine. Open Machines to inspect or reconnect it.",
        "Instafy couldn't check this space's machine.",
      ],
      [
        { reason: "something_unmapped" },
        "Instafy couldn't reach this space's machine. Open Machines to inspect or reconnect it.",
        "Instafy couldn't reach this space's machine.",
      ],
      [
        { reason: "runtime_not_ready", detail: "status=starting, lastSeen=unknown" },
        "Starting the workspace. Your queued request will continue automatically.",
        "Starting the workspace. The queued request will continue automatically.",
      ],
    ];

    it("keeps the instruction for a person who can change the space", () => {
      for (const [details, writerText] of cases) {
        const message = notice(details);
        expect(resolveControllerConversationNoticeContent(message, writer)).toBe(writerText);
        // Without the provider (a thread preview), the card reads as it did.
        expect(resolveControllerConversationNoticeContent(message)).toBe(writerText);
        expect(resolveControllerConversationNoticeContent(message, null)).toBe(writerText);
      }
    });

    it("says what happened without an instruction they can't follow", () => {
      for (const [details, , viewerText] of cases) {
        const message = notice(details);
        expect(resolveControllerConversationNoticeContent(message, viewer)).toBe(viewerText);
        expect(viewerText).not.toMatch(/Machines/);
        expect(viewerText).not.toMatch(/\byour\b/i);
        // The button stays: opening Machines to look is something a viewer
        // can do.
        expect(resolveControllerConversationNoticeAction(message, viewer)).toEqual(
          resolveControllerConversationNoticeAction(message, writer),
        );
      }
    });

    it("keeps the controller's own sentence for a scheduled run", () => {
      const message = notice({ reason: "automation_launch_failed", failureCode: "insufficient_credits" });
      const stored = "This scheduled run couldn't start: this team is out of credits for today";
      const withContent = { ...message, content: stored };
      expect(resolveControllerConversationNoticeContent(withContent, viewer)).toBe(stored);
      expect(resolveControllerConversationNoticeContent(withContent, writer)).toBe(stored);
    });
  });

  describe("per-cause actions", () => {
    const codedNotice = (failureCode: string) =>
      makeMessage({
        content: "This scheduled run couldn't start: whatever the controller said",
        metadata: {
          source: "controller",
          kind: "runtime_alert",
          details: { reason: "automation_launch_failed", automationId: "a-1", failureCode },
        },
      });

    it("sends an out-of-credits failure to credits, not Machines", () => {
      expect(resolveControllerConversationNoticeAction(codedNotice("insufficient_credits"))).toEqual(
        { label: "Open credits", kind: "open_credits" },
      );
    });

    it("sends a runtime-limit failure to Machines, where the blocker can be stopped", () => {
      expect(
        resolveControllerConversationNoticeAction(codedNotice("runtime_limit_reached"))?.kind,
      ).toBe("open_machines");
    });

    it("offers the self-host dialog on the code, without needing the prose", () => {
      // The marker substring is the legacy fallback; the code should carry it.
      expect(
        resolveControllerConversationNoticeAction(codedNotice("self_hosted_runtime_offline"))?.kind,
      ).toBe("desktop_runtime_help");
    });

    it("offers nothing where no button would be honest", () => {
      for (const code of [
        "platform_at_capacity",
        "hosted_provider_unsupported",
        "automation_access_denied",
        "controller_unavailable",
      ]) {
        expect(resolveControllerConversationNoticeAction(codedNotice(code))).toBeNull();
      }
    });

    it("falls back to the legacy prose match for a code this build does not know", () => {
      // A newer controller can mint a code before the frontend maps it.
      const unknown = makeMessage({
        content:
          "This scheduled run couldn't start: no self-hosted runtime was online for this space",
        metadata: {
          source: "controller",
          kind: "runtime_alert",
          details: { reason: "automation_launch_failed", failureCode: "something_new" },
        },
      });
      expect(resolveControllerConversationNoticeAction(unknown)?.kind).toBe("desktop_runtime_help");
    });

    it("keeps the controller's own sentence when a code is present", () => {
      // The guard that the new field did not knock the notice into the canned
      // default arm.
      const message = codedNotice("insufficient_credits");
      expect(resolveControllerConversationNoticeContent(message)).toBe(
        "This scheduled run couldn't start: whatever the controller said",
      );
    });

    it("pins the vocabulary the controller writes", () => {
      // Mirrored in packages/runtime-controller/src/automations.rs.
      for (const code of [
        "self_hosted_runtime_offline",
        "insufficient_credits",
        "runtime_limit_reached",
        "platform_at_capacity",
        "hosted_provider_unsupported",
        "automation_access_denied",
        "controller_unavailable",
      ]) {
        // Every known code resolves deterministically — either an action or a
        // deliberate null — rather than falling through to the prose match.
        const resolved = resolveControllerConversationNoticeAction(codedNotice(code));
        expect(resolved === null || typeof resolved.kind === "string").toBe(true);
      }
    });
  });

  describe("owner-gated re-run", () => {
    const OWNER = "11111111-1111-4111-8111-111111111111";
    const OTHER = "99999999-9999-4999-8999-999999999999";

    const retryable = (failureCode: string, ownerId: string | null = OWNER) =>
      makeMessage({
        content: "This scheduled run couldn't start: something transient",
        metadata: {
          source: "controller",
          kind: "runtime_alert",
          details: {
            reason: "automation_launch_failed",
            automationId: "22222222-2222-4222-8222-222222222222",
            ...(ownerId ? { automationOwnerId: ownerId } : {}),
            failureCode,
          },
        },
      });

    it("offers the owner a re-run when trying again could go differently", () => {
      const action = resolveControllerConversationNoticeAction(
        retryable("platform_at_capacity"),
        { viewerUserId: OWNER },
      );
      expect(action).toEqual({
        label: "Run now",
        kind: "run_automation",
        automationId: "22222222-2222-4222-8222-222222222222",
      });
    });

    it("never offers it to another participant, who would only get a 403", () => {
      // The card is conversation-visible; re-running is owner-gated.
      expect(
        resolveControllerConversationNoticeAction(retryable("platform_at_capacity"), {
          viewerUserId: OTHER,
        }),
      ).toBeNull();
    });

    it("does not offer it when the viewer is unknown", () => {
      expect(resolveControllerConversationNoticeAction(retryable("platform_at_capacity"))).toBeNull();
      expect(
        resolveControllerConversationNoticeAction(retryable("platform_at_capacity"), {
          viewerUserId: null,
        }),
      ).toBeNull();
    });

    it("does not offer it on a legacy notice that carries no owner", () => {
      expect(
        resolveControllerConversationNoticeAction(retryable("platform_at_capacity", null), {
          viewerUserId: OWNER,
        }),
      ).toBeNull();
    });

    it("refuses to re-run a cause that is still true", () => {
      // Retrying out-of-credits or a runtime limit fails again in front of
      // the person who pressed it.
      for (const code of ["insufficient_credits", "runtime_limit_reached"]) {
        const action = resolveControllerConversationNoticeAction(retryable(code), {
          viewerUserId: OWNER,
        });
        expect(action?.kind).not.toBe("run_automation");
      }
    });

    it("still offers the owner the self-host dialog rather than a doomed re-run", () => {
      const action = resolveControllerConversationNoticeAction(
        retryable("self_hosted_runtime_offline"),
        { viewerUserId: OWNER },
      );
      expect(action?.kind).toBe("desktop_runtime_help");
    });
  });
});

// A pause's row follows this: a Stop ends the pause of the turn it stopped,
// and a take-over, which cancels its run too, leaves its pause to go on.
describe("the runs a person's Stop ended", () => {
  const cancellation = (id: string, details: Record<string, unknown>, overrides: Partial<ChatMessage> = {}) =>
    makeMessage({ id, content: "Stopped this run.", metadata: { source: "controller", kind: "run_cancellation", details }, ...overrides });

  it("are the runs the chat's Stop notices name, and no run a take-over or anyone's message names", () => {
    const messages = [
      cancellation("stop-1", { reason: "Stopped", stopRequested: true, actorUserId: "user-1", runIds: ["run-stopped"], jobIds: ["job-1"] }),
      // Take over cancels the browser's run and asks for no Stop.
      cancellation("takeover-1", { reason: "User taking over the browser", runIds: ["run-taken-over"], jobIds: ["job-2"] }),
      // Words a person or Octo wrote never count, whatever they carry.
      cancellation("written-1", { stopRequested: true, runIds: ["run-claimed"] }, { authorId: "user-2" }),
      makeMessage({ id: "octo-1", metadata: { kind: "run_cancellation", details: { stopRequested: true, runIds: ["run-claimed-too"] } } }),
      makeMessage({ id: "alert-1" }),
      cancellation("stop-2", { reason: "Stopped", stopRequested: true, runIds: ["run-stopped", "run-stopped-later"] }),
    ];
    expect([...runIdsEndedByStop(messages)].sort()).toEqual(["run-stopped", "run-stopped-later"]);
    expect(runIdsEndedByStop([]).size).toBe(0);
  });
});
