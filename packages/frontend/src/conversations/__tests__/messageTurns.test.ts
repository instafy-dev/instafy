import { describe, expect, it } from "vitest";

import {
  earlierTurnEndedAtMs,
  earlierTurnWaitingLine,
  firstOwnTurnNotStarted,
  MESSAGE_TURNS_KEY,
  nextWaitingTurn,
  waitsForEarlierTurn,
} from "../messageTurns";

const FIRST = "4e9f3c4a-6a47-4a0e-9d5f-2a1f0f7b9c11";
const SECOND = "7c2d1e0f-3b4a-4c5d-8e6f-9a0b1c2d3e4f";

function waitingRun(stamp: unknown = { version: 1, after: [{ runId: FIRST, agent: "a" }] }) {
  return { status: "queued" as const, metadata: { [MESSAGE_TURNS_KEY]: stamp } };
}

const twoEarlier = {
  version: 1,
  after: [
    { runId: FIRST, agent: "a" },
    { runId: SECOND, agent: "b" },
  ],
};

describe("earlierTurnWaitingLine", () => {
  it("names the agent whose turn a queued turn waits for", () => {
    for (const status of ["queued", "in_progress", "awaiting_approval"] as const) {
      expect(earlierTurnWaitingLine(waitingRun(), { [FIRST]: { status } })).toBe("Waiting for @a to finish…");
    }
  });

  it("names the latest earlier agent still running, so a stopped middle one is passed over", () => {
    const run = waitingRun(twoEarlier);
    expect(
      earlierTurnWaitingLine(run, { [FIRST]: { status: "in_progress" }, [SECOND]: { status: "queued" } }),
    ).toBe("Waiting for @b to finish…");
    expect(
      earlierTurnWaitingLine(run, { [FIRST]: { status: "in_progress" }, [SECOND]: { status: "canceled" } }),
    ).toBe("Waiting for @a to finish…");
  });

  it("says a turn waits for its own agent's earlier turn, when the message found that agent busy", () => {
    const busyAgentsPart = {
      status: "queued" as const,
      metadata: {
        agent: { handle: "@Claudy" },
        [MESSAGE_TURNS_KEY]: { version: 1, after: [{ runId: FIRST, agent: "claudy" }, { runId: SECOND, agent: "codey" }] },
      },
    };
    expect(
      earlierTurnWaitingLine(busyAgentsPart, { [FIRST]: { status: "in_progress" }, [SECOND]: { status: "success" } }),
    ).toBe("Waiting for @claudy's earlier turn to finish…");
    expect(
      earlierTurnWaitingLine(busyAgentsPart, { [FIRST]: { status: "success" }, [SECOND]: { status: "in_progress" } }),
    ).toBe("Waiting for @codey to finish…");
  });

  it("says nothing once every earlier turn has ended, so the turn reads what it otherwise would", () => {
    for (const status of ["success", "failed", "canceled", "merged"] as const) {
      expect(earlierTurnWaitingLine(waitingRun(), { [FIRST]: { status } })).toBeNull();
    }
  });

  it("says nothing when the page does not have the earlier runs", () => {
    expect(earlierTurnWaitingLine(waitingRun(), {})).toBeNull();
    expect(earlierTurnWaitingLine(waitingRun(), null)).toBeNull();
  });

  it("says nothing for a turn that started or waits for none", () => {
    const runs = { [FIRST]: { status: "in_progress" as const } };
    expect(earlierTurnWaitingLine({ ...waitingRun(), status: "in_progress" }, runs)).toBeNull();
    expect(earlierTurnWaitingLine({ status: "queued", metadata: {} }, runs)).toBeNull();
    expect(earlierTurnWaitingLine({ status: "queued", metadata: null }, runs)).toBeNull();
    expect(earlierTurnWaitingLine(null, runs)).toBeNull();
  });

  it("reads only the controller's version 1 stamp, with runs and agents", () => {
    const runs = { [FIRST]: { status: "in_progress" as const } };
    expect(earlierTurnWaitingLine(waitingRun({ version: 2, after: [{ runId: FIRST, agent: "a" }] }), runs)).toBeNull();
    expect(earlierTurnWaitingLine(waitingRun({ version: 1, after: [{ runId: FIRST, agent: " " }] }), runs)).toBeNull();
    expect(earlierTurnWaitingLine(waitingRun({ version: 1, after: [{ agent: "a" }] }), runs)).toBeNull();
    expect(earlierTurnWaitingLine(waitingRun({ version: 1, afterRunId: FIRST, afterAgent: "a" }), runs)).toBeNull();
    expect(earlierTurnWaitingLine(waitingRun("a"), runs)).toBeNull();
  });
});

describe("waitsForEarlierTurn and earlierTurnEndedAtMs", () => {
  it("a turn waits while an earlier turn runs, and its own wait starts when the last one ended", () => {
    const run = waitingRun(twoEarlier);
    const running = {
      [FIRST]: { status: "success" as const, updatedAt: "2026-11-24T22:00:00.000Z" },
      [SECOND]: { status: "in_progress" as const, updatedAt: "2026-11-24T22:05:00.000Z" },
    };
    expect(waitsForEarlierTurn(run, running)).toBe(true);
    expect(earlierTurnEndedAtMs(run, running)).toBe(0);

    const ended = {
      [FIRST]: { status: "success" as const, updatedAt: "2026-11-24T22:00:00.000Z" },
      [SECOND]: { status: "failed" as const, updatedAt: "2026-11-24T22:05:00.000Z" },
    };
    expect(waitsForEarlierTurn(run, ended)).toBe(false);
    expect(earlierTurnEndedAtMs(run, ended)).toBe(Date.parse("2026-11-24T22:05:00.000Z"));
    expect(earlierTurnEndedAtMs(run, {})).toBe(0);
    expect(earlierTurnEndedAtMs({ status: "queued", metadata: {} }, ended)).toBe(0);
  });
});

describe("nextWaitingTurn", () => {
  const waiting = (id: string, after: Array<{ runId: string; agent: string }>) => ({
    id,
    ...waitingRun({ version: 1, after }),
  });
  // "@a …, @b …, @c …" while @a works: each waits for every agent before it.
  const second = waiting(SECOND, [{ runId: FIRST, agent: "a" }]);
  const third = waiting("9d1f0b6e-2c3a-4b5c-8d7e-0f1a2b3c4d5e", twoEarlier.after);

  it("is the turn that waits for none of the others, so its line names the agent at work", () => {
    for (const turns of [[second, third], [third, second]]) {
      expect(nextWaitingTurn(turns)).toBe(second);
    }
    const runs = { [FIRST]: { status: "in_progress" as const }, [SECOND]: { status: "queued" as const } };
    expect(earlierTurnWaitingLine(second, runs)).toBe("Waiting for @a to finish…");
    expect(earlierTurnWaitingLine(third, runs)).toBe("Waiting for @b to finish…");
  });

  it("is the first given of turns that don't wait for each other, and null of none", () => {
    const other = waiting("1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", [{ runId: "another-run", agent: "d" }]);
    expect(nextWaitingTurn([other, second])).toBe(other);
    expect(nextWaitingTurn([])).toBeNull();
  });
});

// "@codey …, @claudy …" sent twice while @claudy waits: its last turn waits
// for both of its own before it, then for the message's earlier one.
describe("firstOwnTurnNotStarted", () => {
  const CODEYS = "9d1f0b6e-2c3a-4b5c-8d7e-0f1a2b3c4d5e";
  const last = {
    status: "queued" as const,
    metadata: {
      agent: { handle: "@Claudy" },
      [MESSAGE_TURNS_KEY]: {
        version: 1,
        after: [
          { runId: FIRST, agent: "claudy" },
          { runId: SECOND, agent: "claudy" },
          { runId: CODEYS, agent: "codey" },
        ],
      },
    },
  };
  const queued = () => ({ status: "queued" as const });

  it("is the agent's first turn that still waits to start, which holds up the others", () => {
    const runs = { [CODEYS]: queued(), [SECOND]: queued(), [FIRST]: queued() };
    expect(firstOwnTurnNotStarted(last, runs)).toBe(runs[FIRST]);
    // Stopped, it holds up none of them.
    expect(firstOwnTurnNotStarted(last, { ...runs, [FIRST]: { status: "canceled" as const } })).toBe(runs[SECOND]);
  });

  it("is none once the agent is at work on one, or has ended them all", () => {
    for (const status of ["in_progress", "awaiting_approval"] as const) {
      expect(firstOwnTurnNotStarted(last, { [FIRST]: { status }, [SECOND]: queued() })).toBeNull();
    }
    const ended = { status: "success" as const };
    expect(firstOwnTurnNotStarted(last, { [FIRST]: ended, [SECOND]: ended, [CODEYS]: queued() })).toBeNull();
  });

  it("is none for a turn that waits only for another agent's, and when the page has none of the runs", () => {
    expect(firstOwnTurnNotStarted(waitingRun(), { [FIRST]: queued() })).toBeNull();
    for (const runs of [{}, null]) {
      expect(firstOwnTurnNotStarted(last, runs)).toBeNull();
    }
    expect(firstOwnTurnNotStarted(null, { [FIRST]: queued() })).toBeNull();
  });
});
