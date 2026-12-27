import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnEngineFailureInput } from "../../../conversations/runFailurePresentation";
import { formatUsageLimitResetTime } from "../../../conversations/usageLimitReset";
import type {
  ControllerRuntimeClaudeCodeLogin,
  ControllerRuntimeStatusEntry,
} from "../../../services/runtimeController/runtimes";
import {
  CLAUDE_CODE_FAILURE_SENTENCES,
  CLAUDE_CODE_SEND_REFUSAL_SENTENCES,
  CLAUDE_CODE_STEER_REFUSED,
  CLAUDE_CODE_TURN_PRESENTATION,
  CLAUDE_CODE_UNSUPPORTED_SENTENCES,
  claudeCodeCannotRunInstafyCommand,
  claudeCodePlanLimitResetsAt,
  claudeCodeSpeakerLine,
  claudeCodeTeammateFailureSentence,
  claudeCodeWaitingLine,
  describeClaudeCodeSendRefusal,
  describeClaudeCodeTurnFailure,
  isClaudeCodeControllerStamped,
  readClaudeCodeStampLoginId,
  type ClaudeCodeFailureCode,
} from "../claudeCodeTurnPresentation";
import { CLAUDE_CODE_COPY } from "../claudeCodeCopy";
import { forgetClaudeCodeRuntimesHereForTests, readThisComputerRuntime } from "../claudeCodeDesktop";
import { setClaudeCodeLogins, setClaudeCodeLoginsLoaderForTests } from "../claudeCodeLoginsStore";
import { bannedWordIn } from "./claudeCodeBannedWords";

// The codes a failed turn carries are runtime-contracts' lists: the same file
// the runtime's and the controller's tests read, so a code renamed on one
// side and not here fails at once.
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../../../../..");
const LANE = JSON.parse(
  readFileSync(resolve(repo, "packages/runtime-contracts/src/claude_code_lane_fixtures.json"), "utf8"),
) as { runtimeFailureCodes: string[]; stopAndSweepFailureCodes: string[] };

const plain = (text: string) => !/\b(?:codex|proxy|https?)\b|[{}]/i.test(text);

function failure(
  code: string | null,
  overrides: Partial<TurnEngineFailureInput> = {},
): TurnEngineFailureInput {
  return {
    metadata: {
      aiAccessMode: "claude-code",
      claudeCode: { version: 1 },
      ...(code ? { claudeCodeFailure: code } : {}),
    },
    rawText: "claude exited",
    plainFirstLine: null,
    readsPlainly: plain,
    runtime: null,
    ...overrides,
  };
}

const WORK = "6f1c2a43-7b7e-4c51-9a0e-2d4b1f6a8c01";
const PERSONAL = "0b8e5d27-91a4-4f6c-b3d2-5e7a9c1f4e02";

/** A runtime that is up, as the controller lists one that runs the space, with what it attests. */
function runtimeEntry(
  claudeCode: Omit<NonNullable<ControllerRuntimeStatusEntry["claudeCode"]>, "logins"> & {
    logins?: Record<string, ControllerRuntimeClaudeCodeLogin>;
  },
  runtimeId = "runtime-1",
): ControllerRuntimeStatusEntry {
  return {
    runtimeId,
    status: "ready",
    health: "online",
    claudeCode: { logins: {}, ...claudeCode },
  } as ControllerRuntimeStatusEntry;
}

/** The same runtime once it stopped: the controller keeps listing it, with what it last attested. */
function stopped(entry: ControllerRuntimeStatusEntry): ControllerRuntimeStatusEntry {
  return { ...entry, status: "stopped", health: "offline" };
}

/** A login as a runtime attests it: ready and signed in, unless said otherwise. */
function login(overrides: Partial<ControllerRuntimeClaudeCodeLogin> = {}): ControllerRuntimeClaudeCodeLogin {
  return { ready: true, reason: null, resetsAt: null, planSignIn: true, signedIn: true, ...overrides };
}

/** A login held until its plan's limit resets at `resetsAt` (11.11). */
function heldLogin(resetsAt: string): ControllerRuntimeClaudeCodeLogin {
  return login({ ready: false, reason: "plan_limit", resetsAt });
}

/** A runtime of the person's with these logins, its program ready. */
function computer(logins: Record<string, ControllerRuntimeClaudeCodeLogin>, runtimeId = "runtime-1") {
  return runtimeEntry({ ready: true, reason: null, cli: "2.1.325", verified: true, logins }, runtimeId);
}

// docs/Local-Engine-Turns.md 5.5, one row per code.
const EXPECTED: Record<ClaudeCodeFailureCode, string> = {
  not_signed_in:
    "Claude Code isn't signed in on the computer running this space. In a terminal there, run claude and sign in with /login, then send your message again.",
  plan_limit:
    "Your Claude plan's usage limit was reached, so this turn stopped. Send your message again after it resets.",
  subscription_unusable:
    "Claude Code couldn’t use this login. Check this agent’s login in Your AI, then retry your original message.",
  binary_missing:
    "Instafy Desktop can't find Claude Code on the computer running this space. Set it up again in Your AI, then send your message again.",
  // The runtime gives this one code for the copy and for a login-shell
  // setting Desktop granted with it (D26), so the sentence names both.
  binary_unsafe:
    "Instafy Desktop won't start this copy of Claude Code because other accounts on this computer can change it, or a setting from your login shell (CLAUDE_CONFIG_DIR or NODE_EXTRA_CA_CERTS) points somewhere it can't use. Set it up again in Your AI.",
  unsupported_version:
    "This version of Claude Code can't take turns from Instafy. Update Claude Code, then send your message again.",
  probe_failed:
    "This version of Claude Code can't take turns from Instafy. Update Claude Code, then send your message again.",
  bare_default:
    "This version of Claude Code no longer lets other apps use your sign-in for a turn, so Instafy can't use it yet.",
  turn_timeout:
    "Claude Code worked past its time limit for one turn, so it was stopped. Its changes stay on this computer and weren't saved to the space.",
  stalled: "Claude Code stopped responding, so this turn was stopped.",
  crashed: "Claude Code stopped unexpectedly, so this turn ended.",
  unexpected_configuration:
    "Claude Code started with settings Instafy didn't ask for, so Instafy stopped this turn.",
  unsafe_import:
    "A CLAUDE.md, CLAUDE.local.md or AGENTS.md file in this space's folder brings in files that aren't part of the space, so Claude Code turns from Instafy can't run here.",
  unsafe_link: "This space links to a file outside it, so Claude Code turns from Instafy can't run here.",
  preflight_failed: "Instafy couldn't check the space folder. Make sure it opens on your computer and has a Git repository, then retry.",
  claude_code_machine_stopped:
    "Instafy Desktop stopped on your computer while Claude Code was working, so the turn ended. Send it again to run it.",
  run_once_interrupted:
    "This Claude Code turn stopped because Instafy on your computer stopped, and it won't run again. Send it again to start over.",
};

/** The person's logins, the first one first. */
const TWO_LOGINS = [
  { id: PERSONAL, label: "Personal", createdAt: "" },
  { id: WORK, label: "Work", createdAt: "" },
];

/** A turn that failed because the login its lease took isn't signed in, or, with null, a stamp that names none. */
function notSignedIn(loginId: string | null, overrides: Partial<TurnEngineFailureInput> = {}): TurnEngineFailureInput {
  return failure("not_signed_in", {
    metadata: {
      aiAccessMode: "claude-code",
      claudeCode: loginId ? { version: 1, loginId } : { version: 1 },
      claudeCodeFailure: "not_signed_in",
    },
    ...overrides,
  });
}

/** A runtime of the person's, by the name it goes by. */
function named(displayName: string, runtimeId = "runtime-1"): ControllerRuntimeStatusEntry {
  return { ...computer({}, runtimeId), displayName };
}

/** Every sentence a Claude Code turn can show, from the module's own functions. */
function everyTurnSentence(): string[] {
  const sentences = Object.keys(EXPECTED).map((code) => describeClaudeCodeTurnFailure(failure(code)));
  sentences.push(
    describeClaudeCodeTurnFailure(
      failure("not_signed_in", { runtime: runtimeEntry({ ready: true, reason: null, cli: "2.1.400", verified: false }) }),
    ),
    describeClaudeCodeTurnFailure(notSignedIn(WORK), TWO_LOGINS),
    describeClaudeCodeTurnFailure(notSignedIn(WORK), TWO_LOGINS, true),
    describeClaudeCodeTurnFailure(notSignedIn(null), null, true),
    describeClaudeCodeTurnFailure(failure("binary_missing"), null, true),
    describeClaudeCodeTurnFailure(failure("plan_limit", { rawText: "5-hour limit reached ∙ resets 2pm" })),
    describeClaudeCodeTurnFailure(
      failure("subscription_unusable", {
        metadata: { aiAccessMode: "claude-code", claudeCode: { version: 1, loginId: WORK }, claudeCodeFailure: "subscription_unusable" },
      }),
      [
        { id: WORK, label: "Work", createdAt: "" },
        { id: PERSONAL, label: "Personal", createdAt: "" },
      ],
    ),
    describeClaudeCodeTurnFailure(failure(null)),
    describeClaudeCodeTurnFailure(failure(null, { plainFirstLine: "Prompt is too long" })),
    claudeCodeTeammateFailureSentence("Sam"),
    claudeCodeTeammateFailureSentence(null),
    ...Object.keys(CLAUDE_CODE_SEND_REFUSAL_SENTENCES).map(
      (code) => describeClaudeCodeSendRefusal({ code, details: null }) ?? "",
    ),
    ...Object.keys(CLAUDE_CODE_UNSUPPORTED_SENTENCES).map(
      (reason) => describeClaudeCodeSendRefusal({ code: "claude_code_turn_unsupported", details: { reason } }) ?? "",
    ),
    describeClaudeCodeSendRefusal({ code: "claude_code_turn_engine_unknown", details: null }) ?? "",
    claudeCodeCannotRunInstafyCommand("/skills"),
    CLAUDE_CODE_STEER_REFUSED,
    claudeCodeWaitingLine({ isViewer: true, name: null }),
    claudeCodeWaitingLine({ isViewer: false, name: "Sam" }),
    claudeCodeWaitingLine(null),
    claudeCodeWaitingLine({ isViewer: true, name: null }, [computer({ [WORK]: heldLogin("2099-01-01T10:00:00Z") })]),
    claudeCodeSpeakerLine({ isViewer: true, name: null }),
    claudeCodeSpeakerLine({ isViewer: true, name: null }, { claudeCode: { version: 1, loginId: WORK } }, [
      { id: WORK, label: "Work", createdAt: "" },
      { id: PERSONAL, label: "Personal", createdAt: "" },
    ]),
    claudeCodeSpeakerLine({ isViewer: false, name: "Sam" }),
    claudeCodeSpeakerLine(null),
  );
  return sentences;
}

describe("Claude Code turn wording", () => {
  afterEach(() => {
    setClaudeCodeLoginsLoaderForTests(null);
  });

  it("has the design's sentence for every failure code", () => {
    expect(Object.keys(CLAUDE_CODE_FAILURE_SENTENCES).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const [code, sentence] of Object.entries(EXPECTED)) {
      expect(describeClaudeCodeTurnFailure(failure(code)), code).toBe(sentence);
    }
  });

  it("words exactly the codes runtime-contracts lists: the runtime's, and the controller's stops and sweeps", () => {
    const codes = [...LANE.runtimeFailureCodes, ...LANE.stopAndSweepFailureCodes];
    expect(codes.length).toBeGreaterThan(0);
    expect(Object.keys(CLAUDE_CODE_FAILURE_SENTENCES).sort()).toEqual([...codes].sort());
  });

  it("never uses a word the banned-word fixture lists", () => {
    for (const sentence of everyTurnSentence()) {
      expect(sentence.length, "empty sentence").toBeGreaterThan(0);
      expect(bannedWordIn(sentence), sentence).toBeNull();
    }
  });

  it("adds the newer-version sentence to not_signed_in only when the runtime says the version is not verified", () => {
    const unverified = runtimeEntry({ ready: true, reason: null, cli: "2.1.400", verified: false });
    expect(describeClaudeCodeTurnFailure(failure("not_signed_in", { runtime: unverified }))).toBe(
      `${EXPECTED.not_signed_in} If you're signed in, this newer Claude Code may no longer let other apps use your sign-in.`,
    );
    const verified = runtimeEntry({ ready: true, reason: null, cli: "2.1.314", verified: true });
    expect(describeClaudeCodeTurnFailure(failure("not_signed_in", { runtime: verified }))).toBe(EXPECTED.not_signed_in);
    // Unknown is not unverified.
    const unknown = runtimeEntry({ ready: true, reason: null, cli: null, verified: null });
    expect(describeClaudeCodeTurnFailure(failure("not_signed_in", { runtime: unknown }))).toBe(EXPECTED.not_signed_in);
    // The flag belongs to not_signed_in alone.
    expect(describeClaudeCodeTurnFailure(failure("crashed", { runtime: unverified }))).toBe(EXPECTED.crashed);
  });

  // A plain `claude` in a terminal opens one login's folder: with several, the
  // person may have nothing to sign in to there (docs/Local-Engine-Turns.md 11.19).
  it("names the login that isn't signed in, and where its folder is, once the person has more than one", () => {
    const manage = "Your AI → Connections → Claude Code on this computer → Manage";
    expect(manage).toContain(`${CLAUDE_CODE_COPY.yourAi.title} → ${CLAUDE_CODE_COPY.yourAi.manage}`);
    const there =
      `Claude Code isn't signed in to your “Work” login on the computer running this space. In Instafy Desktop there, open ${manage} to see this login's folder, sign in to it in a terminal with /login, then send your message again.`;
    expect(describeClaudeCodeTurnFailure(notSignedIn(WORK), TWO_LOGINS)).toBe(there);
    expect(describeClaudeCodeTurnFailure(notSignedIn(WORK, { runtime: named("Studio Mac") }), TWO_LOGINS)).toBe(
      there.replace("the computer running this space", "Studio Mac"),
    );
    // At that very computer, Your AI is in the app they are in.
    expect(describeClaudeCodeTurnFailure(notSignedIn(WORK), TWO_LOGINS, true)).toBe(
      `Claude Code isn't signed in to your “Work” login on this computer. Open ${manage} to see this login's folder, sign in to it in a terminal with /login, then send your message again.`,
    );
    const unverified = runtimeEntry({ ready: true, reason: null, cli: "2.1.400", verified: false });
    expect(describeClaudeCodeTurnFailure(notSignedIn(WORK, { runtime: unverified }), TWO_LOGINS)).toBe(
      `${there} If you're signed in, this newer Claude Code may no longer let other apps use your sign-in.`,
    );
    // One login, none listed yet, a stamp that names none, or a login that isn't theirs: no name.
    expect(describeClaudeCodeTurnFailure(notSignedIn(WORK), TWO_LOGINS.slice(1))).toBe(EXPECTED.not_signed_in);
    expect(describeClaudeCodeTurnFailure(notSignedIn(WORK), null)).toBe(EXPECTED.not_signed_in);
    expect(describeClaudeCodeTurnFailure(notSignedIn(null), TWO_LOGINS)).toBe(EXPECTED.not_signed_in);
    expect(describeClaudeCodeTurnFailure(notSignedIn("9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"), TWO_LOGINS)).toBe(
      EXPECTED.not_signed_in,
    );
  });

  it("gives one remedy for a login that isn't signed in, in the chat and in Your AI", () => {
    const logins = CLAUDE_CODE_COPY.yourAi.logins;
    const remedy = "run claude and sign in with /login";
    for (const sentence of [
      logins.notSignedInUsualFolder,
      EXPECTED.not_signed_in,
      describeClaudeCodeTurnFailure(notSignedIn(null), null, true),
    ]) {
      expect(sentence).toMatch(new RegExp(`In a terminal(?: there)?, ${remedy}[.,]`, "u"));
    }
    // A login with a folder of its own: the same, in that folder.
    for (const sentence of [logins.notSignedIn, describeClaudeCodeTurnFailure(notSignedIn(WORK), TWO_LOGINS)]) {
      expect(sentence).toMatch(/\bin a terminal\b/iu);
      expect(sentence).toMatch(/\bthis (?:login's )?folder\b/u);
      expect(sentence).toContain("with /login");
    }
  });

  // Studio names every runtime Desktop starts "Instafy Desktop"
  // (runtime/desktopSpaceStart.ts), which names no computer.
  describe("the computer a failed turn ran on", () => {
    const HERE = "99999999-8888-4777-8666-555555555555";

    beforeEach(() => {
      forgetClaudeCodeRuntimesHereForTests();
      vi.stubGlobal("window", {
        instafyDesktop: { desktopRuntimeStatus: async () => ({ running: true, projectId: "project-1", runtimeId: HERE }) },
      });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      forgetClaudeCodeRuntimesHereForTests();
    });

    const ranOn = (code: ClaudeCodeFailureCode, entry: ControllerRuntimeStatusEntry) =>
      describeClaudeCodeTurnFailure(failure(code, { runtime: entry }));

    it("is this computer to the person at it, once Instafy Desktop says it ran the turn here", async () => {
      const desktop = named("Instafy Desktop", HERE);
      // Until Desktop answers, and on every other computer, never the app's name.
      expect(ranOn("not_signed_in", desktop)).toBe(EXPECTED.not_signed_in);
      await readThisComputerRuntime();
      expect(ranOn("not_signed_in", desktop)).toBe(
        "Claude Code isn't signed in on this computer. In a terminal, run claude and sign in with /login, then send your message again.",
      );
      expect(ranOn("binary_missing", desktop)).toBe(
        "Instafy Desktop can't find Claude Code on this computer. Set it up again in Your AI, then send your message again.",
      );
      // Another of their computers is not this one, whatever both go by.
      expect(ranOn("not_signed_in", named("Instafy Desktop", "another-runtime"))).toBe(EXPECTED.not_signed_in);
      expect(ranOn("not_signed_in", named("Studio Mac", "another-runtime"))).toContain("isn't signed in on Studio Mac.");
    });

    it("stays this computer once Desktop replaced the runtime that ran it", async () => {
      await readThisComputerRuntime();
      vi.stubGlobal("window", {
        instafyDesktop: { desktopRuntimeStatus: async () => ({ running: true, projectId: "project-1", runtimeId: "replacement" }) },
      });
      await readThisComputerRuntime();
      expect(ranOn("not_signed_in", named("Instafy Desktop", HERE))).toContain("isn't signed in on this computer.");
    });

    it("is asked of Desktop while a line of the engine's shows, and told to it", async () => {
      setClaudeCodeLoginsLoaderForTests(async () => ({ success: true, logins: [] }));
      const changed = vi.fn();
      const stop = CLAUDE_CODE_TURN_PRESENTATION.subscribe?.(changed);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(changed).toHaveBeenCalled();
      expect(CLAUDE_CODE_TURN_PRESENTATION.describeTurnFailure(notSignedIn(null, { runtime: named("Instafy Desktop", HERE) }))).toContain(
        "on this computer.",
      );
      stop?.();
      setClaudeCodeLoginsLoaderForTests(null);
    });
  });

  it("adds the reset time to plan_limit when the failure's text gives one", () => {
    const sentence = (rawText: string) => describeClaudeCodeTurnFailure(failure("plan_limit", { rawText }));
    const base = "Your Claude plan's usage limit was reached, so this turn stopped. Send your message again after it resets";
    expect(sentence("5-hour limit reached ∙ resets 2pm")).toBe(`${base} at 2pm.`);
    expect(sentence("Claude usage limit reached. Your limit will reset at 5pm (America/Los_Angeles).")).toBe(
      `${base} at 5pm (America/Los_Angeles).`,
    );
    expect(sentence("Usage limit reached, resets in 3 hours")).toBe(`${base} in 3 hours.`);
    // The moment the runtime adds in UTC reads in the reader's own clock, never as UTC.
    const utc = sentence("Claude AI usage limit reached\nThe limit resets at 2026-11-14 23:03 UTC.");
    expect(utc).not.toContain("UTC");
    expect(utc).toMatch(new RegExp(`^${base} at .+\\.$`, "u"));
    expect(utc).toContain(
      new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(Date.UTC(2026, 10, 14, 23, 3))),
    );
    // No time, a time that names the plumbing, or one too long: the plain sentence.
    expect(sentence("Usage limit reached.")).toBe(EXPECTED.plan_limit);
    expect(sentence("limit reached, resets 2pm {\"type\":\"rate_limit\"}")).toBe(EXPECTED.plan_limit);
    expect(sentence(`resets 1${"0".repeat(60)}`)).toBe(EXPECTED.plan_limit);
  });

  it("names a refused login without assuming why it failed, once the person has more than one", () => {
    const unusable = (loginId: string | null) =>
      failure("subscription_unusable", {
        metadata: {
          aiAccessMode: "claude-code",
          claudeCode: loginId ? { version: 1, loginId } : { version: 1 },
          claudeCodeFailure: "subscription_unusable",
        },
        // Claude Code's own words stay behind Details.
        rawText:
          "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing",
      });
    const two = [
      { id: WORK, label: "Work", createdAt: "" },
      { id: PERSONAL, label: "Personal", createdAt: "" },
    ];
    expect(describeClaudeCodeTurnFailure(unusable(PERSONAL), two)).toBe(
      "Claude Code couldn’t use the “Personal” login. Check this agent’s login in Your AI, then retry your original message.",
    );
    // One login, none listed yet, a stamp that names none, or a login that isn't theirs: no name.
    expect(describeClaudeCodeTurnFailure(unusable(PERSONAL), [two[1]!])).toBe(EXPECTED.subscription_unusable);
    expect(describeClaudeCodeTurnFailure(unusable(PERSONAL), null)).toBe(EXPECTED.subscription_unusable);
    expect(describeClaudeCodeTurnFailure(unusable(null), two)).toBe(EXPECTED.subscription_unusable);
    expect(describeClaudeCodeTurnFailure(unusable("9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"), two)).toBe(
      EXPECTED.subscription_unusable,
    );
  });

  it("says anything else stopped with an error, with its first line only when that line reads plainly", () => {
    expect(describeClaudeCodeTurnFailure(failure(null))).toBe("Claude Code stopped with an error.");
    expect(describeClaudeCodeTurnFailure(failure("some_future_code"))).toBe("Claude Code stopped with an error.");
    expect(describeClaudeCodeTurnFailure(failure(null, { plainFirstLine: "Prompt is too long" }))).toBe(
      "Claude Code stopped with an error: Prompt is too long",
    );
  });

  it("tells everyone else only that it couldn't finish on the sender's computer", () => {
    expect(claudeCodeTeammateFailureSentence("Sam")).toBe("Claude Code couldn't finish this turn on Sam's computer.");
    expect(claudeCodeTeammateFailureSentence("  ")).toBe(
      "Claude Code couldn't finish this turn on the sender's computer.",
    );
    expect(claudeCodeTeammateFailureSentence(null)).toBe(
      "Claude Code couldn't finish this turn on the sender's computer.",
    );
  });

  // docs/Local-Engine-Turns.md 11.4, 11.6: the refusals a send to a Claude
  // Code agent can get, before anything is recorded.
  it("words every send refusal by its code, and a turn Claude Code can't take by its reason", () => {
    const refusal = (code: string, details: unknown = null) => describeClaudeCodeSendRefusal({ code, details });
    expect(refusal("claude_code_turn_not_allowed")).toBe(
      "Claude Code turns aren't on for your account. Choose another AI for this agent in Your AI.",
    );
    const unsupported = (reason: unknown) => refusal("claude_code_turn_unsupported", { reason });
    expect(unsupported("browser")).toBe("Claude Code can't use Instafy's browser. Ask an agent that uses another AI.");
    expect(unsupported("team_plan")).toBe("Claude Code agents can't take part in a team plan yet.");
    expect(unsupported("attachments")).toBe("Claude Code can't take attachments yet. Send your message without them.");
    expect(unsupported("command")).toBe(
      "Claude Code reads a message that starts with / as its own command, so it wasn't sent. Start your message another way.",
    );
    expect(unsupported("empty")).toBe("There's nothing to send.");
    expect(unsupported("too_long")).toBe("Claude Code takes messages of at most 100,000 characters.");
    expect(unsupported("execution_mode")).toBe("Claude Code can't take a turn that waits for your approval.");
    expect(unsupported("write_scope")).toBe(
      "Claude Code can't be held to part of the space's files while other agents write, so it can't take this turn. Send it the message on its own.",
    );
    expect(unsupported("instafy_feature")).toBe("Claude Code can't do this: it needs one of Instafy's own tools.");
    expect(unsupported("delegated")).toBe(
      "Claude Code takes turns only from its own person, never from another agent's job.",
    );
    // A reason this client does not know yet, or none, never shows the
    // controller's raw text.
    expect(unsupported("something_new")).toBe("Claude Code couldn't take this message.");
    expect(unsupported(null)).toBe("Claude Code couldn't take this message.");
    expect(refusal("claude_code_turn_unsupported")).toBe("Claude Code couldn't take this message.");
    expect(Object.keys(CLAUDE_CODE_UNSUPPORTED_SENTENCES).sort()).toEqual(
      [
        "attachments",
        "browser",
        "command",
        "delegated",
        "empty",
        "execution_mode",
        "instafy_feature",
        "team_plan",
        "too_long",
        "write_scope",
      ],
    );
  });

  it("names one of Instafy's own commands, and leaves every other to Claude Code", () => {
    const refusal = (text: string, reason = "command") =>
      describeClaudeCodeSendRefusal({ code: "claude_code_turn_unsupported", details: { reason }, text });
    const cannotRun = (command: string) =>
      `Claude Code can't run ${command}. Ask an agent that uses another AI, or choose another AI for this agent in Your AI.`;
    expect(refusal("/skills import https://github.com/acme/skills --start")).toBe(cannotRun("/skills"));
    expect(refusal("  /SKILLS")).toBe(cannotRun("/skills"));
    expect(refusal("/learn:collect 6")).toBe(cannotRun("/learn"));
    for (const text of ["/compact", "/skillsets", "/", "/ skills", "", "see /skills"]) {
      expect(refusal(text), text).toBe(CLAUDE_CODE_UNSUPPORTED_SENTENCES.command);
    }
    // Another reason keeps its own words, whatever the message starts with.
    expect(refusal("/skills list", "attachments")).toBe(CLAUDE_CODE_UNSUPPORTED_SENTENCES.attachments);
  });

  // Version 1's refusals are gone (11.14): any other Claude Code code reads
  // the one plain sentence, and a code that is not Claude Code's is not its
  // to word.
  it("words any other Claude Code refusal plainly, and no other code", () => {
    const refusal = (code: string) => describeClaudeCodeSendRefusal({ code, details: { reason: "turn_active" } });
    for (const code of [
      "claude_code_turn_not_person",
      "claude_code_turn_not_plain",
      "claude_code_conversation_granted",
      "claude_code_turn_active",
      "claude_code_machine_busy",
      "claude_code_runtime_not_ready",
      "claude_code_turn_engine_unknown",
    ]) {
      expect(refusal(code), code).toBe("Claude Code couldn't take this message.");
    }
    expect(Object.keys(CLAUDE_CODE_SEND_REFUSAL_SENTENCES)).toEqual(["claude_code_turn_not_allowed"]);
    expect(refusal("dispatch_lane_busy")).toBeNull();
    expect(refusal("project_not_found")).toBeNull();
  });

  it("words a refused Steer, and only Claude Code's own refusal", () => {
    expect(CLAUDE_CODE_TURN_PRESENTATION.describeSteerRefusal("claude_code_turn_takes_no_input")).toBe(
      "This Claude Code turn can't take more words while it runs. Queue your message instead.",
    );
    expect(CLAUDE_CODE_TURN_PRESENTATION.describeSteerRefusal("no_active_job")).toBeNull();
  });

  // 11.14: while no computer has taken it, by viewer.
  it("waits for its person's computer, or their Claude plan's limit while one of their computers holds it", () => {
    const now = Date.UTC(2026, 10, 19, 12, 0);
    const holding = (resetsAt: string, runtimeId = "runtime-1") => computer({ [WORK]: heldLogin(resetsAt) }, runtimeId);
    expect(claudeCodeWaitingLine({ isViewer: true, name: "Sam" }, [], now)).toBe("Waiting for your computer…");
    expect(claudeCodeWaitingLine({ isViewer: false, name: "Sam" }, [], now)).toBe("Waiting for Sam's computer…");
    expect(claudeCodeWaitingLine({ isViewer: false, name: null }, [], now)).toBe("Waiting for the sender's computer…");
    expect(claudeCodeWaitingLine(null, [], now)).toBe("Waiting for the sender's computer…");

    const at = Date.UTC(2026, 10, 19, 14, 30);
    const local = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(at));
    expect(claudeCodeWaitingLine({ isViewer: true, name: null }, [holding("2026-11-19T14:30:00Z")], now)).toBe(
      `Waiting for your Claude plan's limit to reset at ${local}…`,
    );
    // The earliest reset of the person's computers here, never a past one.
    expect(
      claudeCodePlanLimitResetsAt([holding("2026-11-19T16:00:00Z", "a"), holding("2026-11-19T14:30:00Z", "b")], now),
    ).toBe(at);
    expect(claudeCodePlanLimitResetsAt([holding("2026-11-19T11:00:00Z")], now)).toBeNull();
    // A ready computer of theirs takes the turn: it waits for nothing else.
    const ready = computer({ [WORK]: login() }, "c");
    expect(claudeCodePlanLimitResetsAt([holding("2026-11-19T14:30:00Z"), ready], now)).toBeNull();
    expect(claudeCodeWaitingLine({ isViewer: true, name: null }, [holding("2026-11-19T14:30:00Z"), ready], now)).toBe(
      "Waiting for your computer…",
    );
    // Only the person's own computers say anything about their plan: a teammate reads whose computer it waits for.
    expect(claudeCodeWaitingLine({ isViewer: false, name: "Sam" }, [holding("2026-11-19T14:30:00Z")], now)).toBe(
      "Waiting for Sam's computer…",
    );
  });

  // 11.19: the plan-limit line reads by the turn's login, from the run's stamp.
  it("waits for the limit of the login the run's stamp names, and only on the computers that attest it", () => {
    const now = Date.UTC(2026, 10, 19, 12, 0);
    const workAt = Date.UTC(2026, 10, 19, 14, 30);
    const personalAt = Date.UTC(2026, 10, 19, 13, 0);
    const local = (at: number) => new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(at));
    const laptop = computer({ [WORK]: heldLogin("2026-11-19T14:30:00Z"), [PERSONAL]: heldLogin("2026-11-19T13:00:00Z") }, "laptop");

    // Each login's own reset, not the earliest of all.
    expect(claudeCodePlanLimitResetsAt([laptop], now, WORK)).toBe(workAt);
    expect(claudeCodePlanLimitResetsAt([laptop], now, PERSONAL)).toBe(personalAt);
    expect(claudeCodeWaitingLine({ isViewer: true, name: null }, [laptop], now, WORK)).toBe(
      `Waiting for your Claude plan's limit to reset at ${local(workAt)}…`,
    );
    // Without a login in the stamp: the earliest reset over all of them.
    expect(claudeCodePlanLimitResetsAt([laptop], now)).toBe(personalAt);

    // Another login ready does not take this turn, whose login is held.
    const workHeldPersonalReady = computer({ [WORK]: heldLogin("2026-11-19T14:30:00Z"), [PERSONAL]: login() });
    expect(claudeCodePlanLimitResetsAt([workHeldPersonalReady], now, WORK)).toBe(workAt);
    // Without a login, any ready one means the turn waits only for its lease.
    expect(claudeCodePlanLimitResetsAt([workHeldPersonalReady], now)).toBeNull();

    // The turn's login ready on another computer of theirs takes it.
    const desktop = computer({ [WORK]: login() }, "desktop");
    expect(claudeCodePlanLimitResetsAt([laptop, desktop], now, WORK)).toBeNull();
    // A computer that attests no such login says nothing of it.
    const elsewhere = computer({ [PERSONAL]: heldLogin("2026-11-19T13:00:00Z") }, "elsewhere");
    expect(claudeCodePlanLimitResetsAt([elsewhere], now, WORK)).toBeNull();
    expect(claudeCodeWaitingLine({ isViewer: true, name: null }, [elsewhere], now, WORK)).toBe("Waiting for your computer…");
    // A login not ready for another reason holds nothing until a reset.
    const unsafe = computer({ [WORK]: login({ ready: false, reason: "binary_unsafe" }) });
    expect(claudeCodePlanLimitResetsAt([unsafe], now, WORK)).toBeNull();
  });

  // A stopped runtime stays in the space's status with what it last attested,
  // and Desktop leaves one behind whenever it replaces its runtime (4.4):
  // after a consent change, a restart, another claude program.
  it("reads only the computers that are up, never what a stopped one last attested", () => {
    const now = Date.UTC(2026, 10, 19, 12, 0);
    const at = Date.UTC(2026, 10, 19, 12, 30);
    const owner = { isViewer: true, name: null };
    const limitLine = `Waiting for your Claude plan's limit to reset at ${formatUsageLimitResetTime(at, now)}…`;
    const holding = computer({ [WORK]: heldLogin("2026-11-19T12:30:00Z") }, "current");

    // The runtime it replaced was last heard from before the limit, so its
    // login still reads ready: that takes no turn, and hides no limit.
    const replaced = stopped(computer({ [WORK]: login() }, "replaced"));
    for (const runtimes of [
      [holding, replaced],
      [replaced, holding],
    ]) {
      expect(claudeCodePlanLimitResetsAt(runtimes, now, WORK)).toBe(at);
      expect(claudeCodeWaitingLine(owner, runtimes, now, WORK)).toBe(limitLine);
      // Also for a turn whose stamp names no login.
      expect(claudeCodeWaitingLine(owner, runtimes, now)).toBe(limitLine);
    }

    // A hold only a stopped runtime attests holds nothing, as its restart
    // forgets it (11.11): the turn waits for a computer.
    expect(claudeCodePlanLimitResetsAt([stopped(holding)], now, WORK)).toBeNull();
    expect(claudeCodeWaitingLine(owner, [stopped(holding)], now, WORK)).toBe("Waiting for your computer…");
    expect(claudeCodeWaitingLine(owner, [stopped(holding)], now)).toBe("Waiting for your computer…");
    // Nor does its reset come before the one a computer that is up reports.
    const stoppedEarlier = stopped(computer({ [WORK]: heldLogin("2026-11-19T12:10:00Z") }, "earlier"));
    expect(claudeCodePlanLimitResetsAt([stoppedEarlier, holding], now, WORK)).toBe(at);

    // Up is what takes work: `ready` or `running`, and heard from lately. A
    // runtime that went quiet, or that only finishes its last work before it
    // quits, says as little as one that stopped.
    for (const off of [
      { ...holding, health: "offline" as const },
      { ...holding, status: "draining" },
    ]) {
      expect(claudeCodePlanLimitResetsAt([off], now, WORK), `${off.status}, ${off.health}`).toBeNull();
    }
    expect(claudeCodePlanLimitResetsAt([{ ...holding, status: "running", health: "idle" }], now, WORK)).toBe(at);
  });

  // 11.20: the controller holds a login until the reset it recorded, whatever
  // a computer attests. One forgets its own hold when Instafy Desktop
  // restarts, and another of the person's never had it.
  it("waits for the limit the controller recorded, also where a computer has the login ready", () => {
    const now = Date.UTC(2026, 10, 19, 12, 0);
    const recordedAt = Date.UTC(2026, 10, 19, 18, 0);
    const owner = { isViewer: true, name: null };
    const limitLine = (at: number) =>
      `Waiting for your Claude plan's limit to reset at ${formatUsageLimitResetTime(at, now)}…`;
    const work = { id: WORK, label: "Work", limitResetsAt: new Date(recordedAt).toISOString() };
    const personal = { id: PERSONAL, label: "Personal" };
    const logins = [personal, work];
    const restarted = computer({ [WORK]: login(), [PERSONAL]: login() });

    expect(claudeCodeWaitingLine(owner, [restarted], now, WORK, logins)).toBe(limitLine(recordedAt));
    // So it does while no computer of theirs runs the space.
    expect(claudeCodeWaitingLine(owner, [], now, WORK, logins)).toBe(limitLine(recordedAt));
    // Once the limit has reset, or where another login is held, a computer is all it waits for.
    expect(claudeCodeWaitingLine(owner, [restarted], recordedAt, WORK, logins)).toBe("Waiting for your computer…");
    expect(claudeCodeWaitingLine(owner, [restarted], now, PERSONAL, logins)).toBe("Waiting for your computer…");
    // As before with a list that names no reset, from an older controller, and before one loaded.
    expect(claudeCodeWaitingLine(owner, [restarted], now, WORK, [personal, { id: WORK, label: "Work" }])).toBe(
      "Waiting for your computer…",
    );
    expect(claudeCodeWaitingLine(owner, [restarted], now, WORK, null)).toBe("Waiting for your computer…");
    // A teammate reads whose computer it waits for: nothing of a plan.
    expect(claudeCodeWaitingLine({ isViewer: false, name: "Sam" }, [restarted], now, WORK, logins)).toBe(
      "Waiting for Sam's computer…",
    );

    // A turn whose stamp names no login takes the first with room: only with
    // none left does it wait for a reset.
    expect(claudeCodeWaitingLine(owner, [restarted], now, null, logins)).toBe("Waiting for your computer…");
    expect(claudeCodeWaitingLine(owner, [restarted], now, null, [work])).toBe(limitLine(recordedAt));
  });

  it("waits for the later of the controller's reset and the one its computers hold the login for", () => {
    const now = Date.UTC(2026, 10, 19, 12, 0);
    const heldAt = Date.UTC(2026, 10, 19, 14, 30);
    const holding = computer({ [WORK]: heldLogin("2026-11-19T14:30:00Z") });
    const until = (at: number) => [{ id: WORK, label: "Work", limitResetsAt: new Date(at).toISOString() }];
    for (const [recordedAt, resetsAt] of [
      [heldAt - 60_000, heldAt],
      [heldAt, heldAt],
      [heldAt + 60_000, heldAt + 60_000],
    ] as const) {
      expect(claudeCodePlanLimitResetsAt([holding], now, WORK, until(recordedAt))).toBe(resetsAt);
    }
    // One the controller cleared still holds here until this computer lets go.
    expect(claudeCodePlanLimitResetsAt([holding], now, WORK, [{ id: WORK, label: "Work" }])).toBe(heldAt);
  });

  it("reads the person's logins as the chat gives them, else as last listed", () => {
    const limitResetsAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    const ready = computer({ [WORK]: login() });
    const owner = { isViewer: true, name: null };
    const stamp = { aiAccessMode: "claude-code", claudeCode: { version: 1, loginId: WORK } };
    const waiting = (signIns?: Parameters<typeof CLAUDE_CODE_TURN_PRESENTATION.describeWaiting>[3]) =>
      CLAUDE_CODE_TURN_PRESENTATION.describeWaiting(owner, [ready], stamp, signIns);
    expect(waiting([{ id: WORK, label: "Work", limitResetsAt }])).toContain("Waiting for your Claude plan's limit to reset at");
    expect(waiting()).toBe("Waiting for your computer…");
    setClaudeCodeLogins([{ id: WORK, label: "Work", createdAt: "2026-11-01T09:00:00Z", limitResetsAt }]);
    expect(waiting()).toContain("Waiting for your Claude plan's limit to reset at");
    expect(waiting(null)).toContain("Waiting for your Claude plan's limit to reset at");
  });

  it("reads the stamp's login through the presentation, only as a UUID", () => {
    const later = new Date(Date.now() + 2 * 60 * 60_000);
    const laptop = computer({ [WORK]: heldLogin(later.toISOString()), [PERSONAL]: login() });
    const owner = { isViewer: true, name: null };
    const stamped = (loginId: unknown) => ({ aiAccessMode: "claude-code", claudeCode: { version: 1, loginId } });
    expect(CLAUDE_CODE_TURN_PRESENTATION.describeWaiting(owner, [laptop], stamped(WORK))).toContain(
      "Waiting for your Claude plan's limit to reset at",
    );
    expect(CLAUDE_CODE_TURN_PRESENTATION.describeWaiting(owner, [laptop], stamped(WORK.toUpperCase()))).toContain(
      "Waiting for your Claude plan's limit to reset at",
    );
    // The stamp names another login, or none: Personal is ready, so the turn waits for its lease.
    expect(CLAUDE_CODE_TURN_PRESENTATION.describeWaiting(owner, [laptop], stamped(PERSONAL))).toBe("Waiting for your computer…");
    expect(CLAUDE_CODE_TURN_PRESENTATION.describeWaiting(owner, [laptop], stamped("work"))).toBe("Waiting for your computer…");
    expect(CLAUDE_CODE_TURN_PRESENTATION.describeWaiting(owner, [laptop], null)).toBe("Waiting for your computer…");

    expect(readClaudeCodeStampLoginId(stamped(WORK.toUpperCase()))).toBe(WORK);
    for (const loginId of ["work", 42, null, `${WORK} `, `{${WORK}}`]) {
      expect(readClaudeCodeStampLoginId(stamped(loginId)), String(loginId)).toBeNull();
    }
    expect(readClaudeCodeStampLoginId({ claudeCode: "loginId" })).toBeNull();
    expect(readClaudeCodeStampLoginId(null)).toBeNull();
  });

  it("says whose own Claude Code ran a reply, in plain words", () => {
    expect(claudeCodeSpeakerLine({ isViewer: false, name: "Sam" })).toBe(
      "Ran on Sam's own Claude Code, on their computer",
    );
    expect(claudeCodeSpeakerLine({ isViewer: true, name: "Sam" })).toBe("Ran on your own Claude Code, on your computer");
    expect(claudeCodeSpeakerLine(null)).toBe("Ran on the sender's own Claude Code, on their computer");
  });

  describe("naming the login that ran a reply (11.19)", () => {
    const stamp = (loginId: string) => ({ aiAccessMode: "claude-code", claudeCode: { version: 1, loginId } });
    const TWO = [
      { id: PERSONAL, label: "Personal", createdAt: "2026-11-01T00:00:00Z" },
      { id: WORK, label: "Work", createdAt: "2026-11-02T00:00:00Z" },
    ];

    it("names it for the turn's own person once they have more than one login", () => {
      expect(claudeCodeSpeakerLine({ isViewer: true, name: "Sam" }, stamp(WORK), TWO)).toBe(
        "Ran on your own Claude Code (Work), on your computer",
      );
      // One login, a login that is not theirs, or none stamped: today's line.
      expect(claudeCodeSpeakerLine({ isViewer: true, name: "Sam" }, stamp(WORK), TWO.slice(1))).toBe(
        "Ran on your own Claude Code, on your computer",
      );
      expect(claudeCodeSpeakerLine({ isViewer: true, name: "Sam" }, stamp("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"), TWO)).toBe(
        "Ran on your own Claude Code, on your computer",
      );
      expect(claudeCodeSpeakerLine({ isViewer: true, name: "Sam" }, { claudeCode: { version: 1 } }, TWO)).toBe(
        "Ran on your own Claude Code, on your computer",
      );
      // Before the list has loaded.
      expect(claudeCodeSpeakerLine({ isViewer: true, name: "Sam" }, stamp(WORK), null)).toBe(
        "Ran on your own Claude Code, on your computer",
      );
    });

    it("never names a login for anyone else", () => {
      expect(claudeCodeSpeakerLine({ isViewer: false, name: "Sam" }, stamp(WORK), TWO)).toBe(
        "Ran on Sam's own Claude Code, on their computer",
      );
      expect(claudeCodeSpeakerLine(null, stamp(WORK), TWO)).toBe("Ran on the sender's own Claude Code, on their computer");
    });

    it("reads the viewer's logins as last listed, and tells its subscribers when they load", async () => {
      let listed: (value: { success: true; logins: typeof TWO }) => void = () => {};
      setClaudeCodeLoginsLoaderForTests(() => new Promise((resolve) => { listed = resolve; }));
      const owner = { isViewer: true, name: null };
      expect(CLAUDE_CODE_TURN_PRESENTATION.describeSpeaker(owner, stamp(WORK))).toBe(
        "Ran on your own Claude Code, on your computer",
      );
      let changes = 0;
      const stop = CLAUDE_CODE_TURN_PRESENTATION.subscribe?.(() => {
        changes += 1;
      });
      listed({ success: true, logins: TWO });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(changes).toBeGreaterThan(0);
      expect(CLAUDE_CODE_TURN_PRESENTATION.describeSpeaker(owner, stamp(WORK))).toBe(
        "Ran on your own Claude Code (Work), on your computer",
      );
      stop?.();
      // A list the row writes after a rename reads at once.
      setClaudeCodeLogins([TWO[0]!, { ...TWO[1]!, label: "Day job" }]);
      expect(CLAUDE_CODE_TURN_PRESENTATION.describeSpeaker(owner, stamp(WORK))).toBe(
        "Ran on your own Claude Code (Day job), on your computer",
      );
    });
  });

  it("counts only the controller's own stamp as a Claude Code turn's", () => {
    expect(isClaudeCodeControllerStamped({ aiAccessMode: "claude-code", claudeCode: { version: 1 } })).toBe(true);
    expect(isClaudeCodeControllerStamped({ turnEngine: "claude-code" })).toBe(false);
    expect(isClaudeCodeControllerStamped({ aiAccessMode: "claude-code" })).toBe(false);
    expect(isClaudeCodeControllerStamped({ claudeCode: { version: 1 } })).toBe(false);
    expect(isClaudeCodeControllerStamped({ aiAccessMode: "claude-code", claudeCode: { version: 2 } })).toBe(false);
    expect(isClaudeCodeControllerStamped({ aiAccessMode: "byoc", claudeCode: { version: 1 } })).toBe(false);
  });
});
