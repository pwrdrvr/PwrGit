import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aggregateAuthorFlow,
  contributionWindow,
  type ContributionEvent,
  type ContributionIdentity,
  type ContributionRecord,
  type ContributionRepo
} from "@pwrgit/shared";
import { openDatabase, type DB } from "../persistence/db";
import { ContributionService } from "./contribution-service";
import type { ContributionProvider } from "./github/contribution-provider";

const RUNS = Number(process.env["PWRGIT_PROPERTY_RUNS"] || 60);
const ZONE = "America/New_York";
const BASE_MS = Date.parse("2026-09-15T12:00:00.000Z");
const NOW_MS = Date.parse("2026-10-15T16:00:00.000Z");
const identity: ContributionIdentity = {
  id: "U1",
  login: "sample-user",
  host: "github.com"
};
const scope = { profileId: "profile1", host: "github.com", viewerId: "U1" };
const repo: ContributionRepo = {
  id: "R1",
  path: "team-org/app",
  owner: "team-org",
  ownerId: "O1",
  ownerKind: "organization",
  visibility: "PRIVATE",
  archived: false,
  fork: false
};

type LogicalOp =
  | {
      kind: "close";
      deltaSec: number;
      eventLagSec: number;
      postUpdateLagSec: number;
    }
  | {
      kind: "reopen";
      deltaSec: number;
      eventLagSec: number;
      postUpdateLagSec: number;
    }
  | {
      kind: "merge";
      deltaSec: number;
      mergeEventLagSec: number;
      mergeCloseLagSec: number;
      hasMergeClose: boolean;
      postUpdateLagSec: number;
      closedAtUsesCloseEvent: boolean;
    }
  | { kind: "touch"; deltaSec: number };

type Scenario = {
  createdOffsetSec: number;
  opsBeforeAuthored: LogicalOp[];
  opsAfterAuthored: LogicalOp[];
  inlineTimelines: boolean;
  /** Whether a post-merge touch (e.g. branch delete / bot comment) happens after merge. */
  postMergeTouchSec: number;
};

type SimulatedPr = {
  authoredRecord: ContributionRecord;
  liveEvents: ContributionEvent[];
  /** Independent ground-truth logical timeline as of authored snapshot. */
  truthAtSnapshot: {
    createdAtMs: number;
    state: "OPEN" | "CLOSED" | "MERGED";
    mergedAtMs: number | null;
    transitions: { kind: "closed" | "reopened" | "merged"; atMs: number }[];
  };
};

function simulatePr(scenario: Scenario): SimulatedPr {
  const createdAtMs = BASE_MS + scenario.createdOffsetSec * 1_000;
  let state: "OPEN" | "CLOSED" | "MERGED" = "OPEN";
  let clockMs = createdAtMs;
  let updatedAtMs = createdAtMs;
  let closedAtMs: number | null = null;
  let mergedAtMs: number | null = null;
  const events: ContributionEvent[] = [];
  const truthTransitions: {
    kind: "closed" | "reopened" | "merged";
    atMs: number;
  }[] = [];
  let nextEventId = 0;

  const applyOp = (op: LogicalOp, recordTruth: boolean) => {
    if (op.kind === "touch") {
      clockMs += op.deltaSec * 1_000;
      updatedAtMs = Math.max(updatedAtMs, clockMs);
      return;
    }
    if (op.kind === "close" && state === "OPEN") {
      const opAtMs = clockMs + op.deltaSec * 1_000;
      state = "CLOSED";
      closedAtMs = opAtMs;
      const eventAtMs = opAtMs + op.eventLagSec * 1_000;
      clockMs = eventAtMs;
      updatedAtMs = Math.max(updatedAtMs, opAtMs + op.postUpdateLagSec * 1_000);
      events.push({
        id: `E_${nextEventId++}`,
        kind: "closed",
        at: new Date(eventAtMs).toISOString()
      });
      if (recordTruth)
        truthTransitions.push({ kind: "closed", atMs: eventAtMs });
      return;
    }
    if (op.kind === "reopen" && state === "CLOSED") {
      const opAtMs = clockMs + op.deltaSec * 1_000;
      state = "OPEN";
      closedAtMs = null;
      const eventAtMs = opAtMs + op.eventLagSec * 1_000;
      clockMs = eventAtMs;
      updatedAtMs = Math.max(updatedAtMs, opAtMs + op.postUpdateLagSec * 1_000);
      events.push({
        id: `E_${nextEventId++}`,
        kind: "reopened",
        at: new Date(eventAtMs).toISOString()
      });
      if (recordTruth)
        truthTransitions.push({ kind: "reopened", atMs: eventAtMs });
      return;
    }
    if (op.kind === "merge" && state === "OPEN") {
      clockMs += op.deltaSec * 1_000;
      state = "MERGED";
      mergedAtMs = clockMs;
      const mergeEventAtMs = clockMs + op.mergeEventLagSec * 1_000;
      const mergeCloseAtMs = mergeEventAtMs + op.mergeCloseLagSec * 1_000;
      closedAtMs =
        op.hasMergeClose && op.closedAtUsesCloseEvent
          ? mergeCloseAtMs
          : mergedAtMs;
      updatedAtMs = Math.max(
        updatedAtMs,
        mergedAtMs + op.postUpdateLagSec * 1_000
      );
      if (op.hasMergeClose && mergeCloseAtMs < mergeEventAtMs) {
        events.push({
          id: `E_${nextEventId++}`,
          kind: "closed",
          at: new Date(mergeCloseAtMs).toISOString()
        });
      }
      events.push({
        id: `E_${nextEventId++}`,
        kind: "merged",
        at: new Date(mergeEventAtMs).toISOString()
      });
      if (op.hasMergeClose && mergeCloseAtMs >= mergeEventAtMs) {
        events.push({
          id: `E_${nextEventId++}`,
          kind: "closed",
          at: new Date(mergeCloseAtMs).toISOString()
        });
      }
      if (recordTruth)
        truthTransitions.push({ kind: "merged", atMs: mergedAtMs });
      if (scenario.postMergeTouchSec > 0) {
        clockMs = Math.max(clockMs, mergeEventAtMs, mergeCloseAtMs) + scenario.postMergeTouchSec * 1_000;
        updatedAtMs = Math.max(updatedAtMs, clockMs);
      }
    }
  };

  for (const op of scenario.opsBeforeAuthored) applyOp(op, true);

  const snapshotState = state;
  const snapshotUpdatedAtMs = updatedAtMs;
  const snapshotClosedAtMs = closedAtMs;
  const snapshotMergedAtMs = mergedAtMs;
  const snapshotTruth = {
    createdAtMs,
    state: snapshotState,
    mergedAtMs: snapshotMergedAtMs,
    transitions: [...truthTransitions]
  };
  const inlineEvents = events.map((event) => ({ ...event }));

  // Mutations happening strictly AFTER authoredInventory read (only possible when
  // timelines() runs separately later).
  if (!scenario.inlineTimelines) {
    // Advance at least 1s past snapshotUpdatedAtMs so post-snapshot mutations occur strictly after.
    clockMs = Math.max(clockMs, snapshotUpdatedAtMs) + 1_000;
    for (const op of scenario.opsAfterAuthored) applyOp(op, false);
  }

  const authoredRecord: ContributionRecord = {
    id: "PR_MODEL_1",
    repo: { ...repo },
    number: 42,
    mergedAt:
      snapshotMergedAtMs !== null
        ? new Date(snapshotMergedAtMs).toISOString()
        : null,
    mergedBy: snapshotMergedAtMs !== null ? identity.id : null,
    author: identity.id,
    lifecycle: {
      createdAt: new Date(createdAtMs).toISOString(),
      updatedAt: new Date(snapshotUpdatedAtMs).toISOString(),
      closedAt:
        snapshotClosedAtMs !== null
          ? new Date(snapshotClosedAtMs).toISOString()
          : null,
      state: snapshotState,
      events: scenario.inlineTimelines ? inlineEvents : [],
      complete: false,
      cursor: null,
      ...(scenario.inlineTimelines ? { expected: inlineEvents.length } : {})
    }
  };

  return {
    authoredRecord,
    liveEvents: events.map((event) => ({ ...event })),
    truthAtSnapshot: snapshotTruth
  };
}

/** Independent ground-truth oracle for a single PR's authored flow over a window. */
function oracleAuthorFlow(
  truth: SimulatedPr["truthAtSnapshot"],
  windowStartMs: number,
  windowEndMs: number
) {
  type OracleState = "NONE" | "OPEN" | "CLOSED" | "MERGED";
  let state: OracleState = "NONE";
  let created = 0;
  let merged = 0;
  let closedUnmerged = 0;
  let reopened = 0;
  const timeline: {
    kind: "created" | "closed" | "reopened" | "merged";
    atMs: number;
  }[] = [{ kind: "created", atMs: truth.createdAtMs }, ...truth.transitions];

  const apply = (
    current: OracleState,
    kind: "created" | "closed" | "reopened" | "merged",
    inWindow: boolean
  ): OracleState => {
    if (kind === "created") {
      if (inWindow) created++;
      return "OPEN";
    }
    if (kind === "closed" && current === "OPEN") {
      if (inWindow) closedUnmerged++;
      return "CLOSED";
    }
    if (kind === "reopened" && current === "CLOSED") {
      if (inWindow) reopened++;
      return "OPEN";
    }
    if (kind === "merged" && current !== "MERGED") {
      if (inWindow) merged++;
      return "MERGED";
    }
    return current;
  };

  for (const step of timeline) {
    if (step.atMs < windowStartMs) state = apply(state, step.kind, false);
  }
  const baseline = state === "OPEN" ? 1 : 0;
  const closedBaseline = state === "CLOSED" ? 1 : 0;

  for (const step of timeline) {
    if (step.atMs >= windowStartMs && step.atMs < windowEndMs) {
      state = apply(state, step.kind, true);
    }
  }
  const ending = state === "OPEN" ? 1 : 0;
  const closedEnding = state === "CLOSED" ? 1 : 0;

  return {
    baseline,
    ending,
    created,
    merged,
    closedUnmerged,
    reopened,
    closedBaseline,
    closedEnding
  };
}

async function replayScenario(scenario: Scenario) {
  const sim = simulatePr(scenario);
  const db: DB = openDatabase(":memory:");
  db.prepare("INSERT INTO profiles(id,name,email) VALUES (?,?,?)").run(
    "profile1",
    "Sample",
    "sample@example.test"
  );
  const hosts = {
    kindFor: () => ({ kind: "github" as const, source: "auto" as const }),
    isEnabled: () => ({ enabled: true, source: "auto" as const })
  };
  const cloneRecord = (record: ContributionRecord): ContributionRecord => ({
    ...record,
    repo: { ...record.repo },
    ...(record.lifecycle
      ? {
          lifecycle: {
            ...record.lifecycle,
            events: record.lifecycle.events.map((e) => ({ ...e }))
          }
        }
      : {})
  });
  const provider: ContributionProvider = {
    verify: async () => identity,
    repositories: async () => ({
      nodes: [{ ...repo }],
      cursor: null,
      more: false,
      totalCount: 1
    }),
    organizations: async () => ({
      nodes: ["team-org"],
      cursor: null,
      more: false
    }),
    pulls: async () => {
      const merged =
        sim.authoredRecord.mergedAt !== null
          ? [
              {
                ...cloneRecord(sim.authoredRecord),
                lifecycle: {
                  ...sim.authoredRecord.lifecycle!,
                  events: [],
                  complete: false,
                  cursor: null
                }
              }
            ]
          : [];
      return {
        nodes: merged,
        cursor: null,
        more: false,
        oldestUpdatedAt: merged[0]?.lifecycle?.updatedAt ?? null
      };
    },
    authored: async () => ({
      nodes: [cloneRecord(sim.authoredRecord)],
      cursor: null,
      more: false,
      totalCount: 1
    }),
    timelines: async (_id, records) =>
      records.map((record) => ({
        id: record.id,
        events: sim.liveEvents.map((event) => ({ ...event })),
        cursor: null,
        more: false,
        filteredCount: sim.liveEvents.length
      }))
  };

  try {
    vi.setSystemTime(new Date(NOW_MS));
    const service = new ContributionService(
      db,
      hosts,
      () => provider,
      async () => {}
    );
    const ledger = await service.syncLedger(scope, "automatic", ZONE);
    expect(
      ledger?.issues,
      `expected zero issues for scenario=${JSON.stringify(scenario)}`
    ).toEqual([]);
    expect(ledger?.status).toBe("complete");
    expect(ledger?.accessibleComplete).toBe(true);
    expect(ledger?.authoredComplete).toBe(true);

    const win = contributionWindow(
      "2026-09-14",
      "2026-10-15",
      ZONE,
      new Date(NOW_MS)
    );
    const actual = aggregateAuthorFlow(ledger!.records, identity.id, win);
    const expected = oracleAuthorFlow(
      sim.truthAtSnapshot,
      Date.parse(win.start),
      Date.parse(win.end)
    );
    expect(actual.complete).toBe(true);
    expect(
      {
        baseline: actual.baseline,
        ending: actual.ending,
        created: actual.created,
        merged: actual.merged,
        closedUnmerged: actual.closedUnmerged,
        reopened: actual.reopened,
        closedBaseline: actual.closedBaseline,
        closedEnding: actual.closedEnding
      },
      `flow mismatch for scenario=${JSON.stringify(scenario)}`
    ).toEqual(expected);
  } finally {
    db.close();
  }
}

const opArb: fc.Arbitrary<LogicalOp> = fc.oneof(
  fc.record({
    kind: fc.constant("close" as const),
    deltaSec: fc.constantFrom(0, 1, 60, 3600, 86_400),
    eventLagSec: fc.constantFrom(0, 1),
    postUpdateLagSec: fc.constantFrom(0, 1, 5)
  }),
  fc.record({
    kind: fc.constant("reopen" as const),
    deltaSec: fc.constantFrom(0, 1, 60, 3600, 86_400),
    eventLagSec: fc.constantFrom(0, 1),
    postUpdateLagSec: fc.constantFrom(0, 1, 5)
  }),
  fc.record({
    kind: fc.constant("merge" as const),
    deltaSec: fc.constantFrom(0, 1, 60, 3600, 86_400),
    mergeEventLagSec: fc.constantFrom(0, 1),
    mergeCloseLagSec: fc.constantFrom(-1, 0, 1, 2, 10),
    hasMergeClose: fc.boolean(),
    postUpdateLagSec: fc.constantFrom(0, 1, 5),
    closedAtUsesCloseEvent: fc.boolean()
  }),
  fc.record({
    kind: fc.constant("touch" as const),
    deltaSec: fc.constantFrom(0, 1, 60)
  })
);

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  // Span before window.start (-10d, -2d), right at window.start, and inside window.
  createdOffsetSec: fc.constantFrom(-86_400 * 10, -86_400 * 2, 0, 86_400, 86_400 * 5),
  opsBeforeAuthored: fc.array(opArb, { minLength: 0, maxLength: 6 }),
  opsAfterAuthored: fc.array(opArb, { minLength: 0, maxLength: 4 }),
  inlineTimelines: fc.boolean(),
  postMergeTouchSec: fc.constantFrom(0, 1, 10)
});

describe("GitHub PR lifecycle timestamp skew & event-ordering model", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW_MS));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reconciles any valid GitHub PR lifecycle with timestamp skew and concurrent post-snapshot transitions", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        await replayScenario(scenario);
      }),
      { numRuns: RUNS }
    );
  });

  // Pinned counterexample #1 (reported live bug on ~15% of real merged PRs):
  // GitHub emits the merge's accompanying ClosedEvent 1-2s after MergedEvent.
  it("accepts a merge's accompanying ClosedEvent stamped after MergedEvent without failing or counting closedUnmerged", async () => {
    await replayScenario({
      createdOffsetSec: 0,
      opsBeforeAuthored: [
        {
          kind: "merge",
          deltaSec: 60,
          mergeEventLagSec: 0,
          mergeCloseLagSec: 1,
          hasMergeClose: true,
          postUpdateLagSec: 5,
          closedAtUsesCloseEvent: false
        }
      ],
      opsAfterAuthored: [],
      inlineTimelines: false,
      postMergeTouchSec: 0
    });
    // Also verify when the PR was OPEN at authoredInventory and merged with +1s ClosedEvent before timelines().
    await replayScenario({
      createdOffsetSec: 0,
      opsBeforeAuthored: [],
      opsAfterAuthored: [
        {
          kind: "merge",
          deltaSec: 60,
          mergeEventLagSec: 0,
          mergeCloseLagSec: 1,
          hasMergeClose: true,
          postUpdateLagSec: 1,
          closedAtUsesCloseEvent: true
        }
      ],
      inlineTimelines: false,
      postMergeTouchSec: 0
    });
  });

  // Pinned counterexample #2:
  // Accompanying ClosedEvent stamped 1s before MergedEvent must not be counted as closedUnmerged.
  it("treats a merge-close event stamped 1s before MergedEvent as part of the merge, not closedUnmerged", async () => {
    await replayScenario({
      createdOffsetSec: 0,
      opsBeforeAuthored: [
        {
          kind: "merge",
          deltaSec: 3600,
          mergeEventLagSec: 0,
          mergeCloseLagSec: -1,
          hasMergeClose: true,
          postUpdateLagSec: 0,
          closedAtUsesCloseEvent: false
        }
      ],
      opsAfterAuthored: [],
      inlineTimelines: false,
      postMergeTouchSec: 0
    });
  });

  // Pinned counterexample #3 (observed on ~8% of real CLOSED PRs):
  // GitHub stamps ClosedEvent 1s after pull.updatedAt and pull.closedAt.
  it("reconciles a CLOSED PR whose ClosedEvent is stamped 1s after pull.updatedAt", async () => {
    await replayScenario({
      createdOffsetSec: -86_400 * 10,
      opsBeforeAuthored: [
        {
          kind: "close",
          deltaSec: 0,
          eventLagSec: 1,
          postUpdateLagSec: 0
        }
      ],
      opsAfterAuthored: [],
      inlineTimelines: false,
      postMergeTouchSec: 0
    });
  });

  // Pinned counterexample #4:
  // Close -> Reopen -> Merge all in the same second uses timeline order, not just timestamp comparison.
  it("uses timeline order when close, reopen, and merge happen in the same second", async () => {
    await replayScenario({
      createdOffsetSec: -86_400 * 10,
      opsBeforeAuthored: [
        { kind: "close", deltaSec: 0, eventLagSec: 0, postUpdateLagSec: 0 },
        { kind: "reopen", deltaSec: 0, eventLagSec: 0, postUpdateLagSec: 0 },
        {
          kind: "merge",
          deltaSec: 0,
          mergeEventLagSec: 0,
          mergeCloseLagSec: 0,
          hasMergeClose: true,
          postUpdateLagSec: 0,
          closedAtUsesCloseEvent: false
        }
      ],
      opsAfterAuthored: [],
      inlineTimelines: false,
      postMergeTouchSec: 0
    });
  });

  it("counts a close and reopen in the same second as the merge", async () => {
    await replayScenario({
      createdOffsetSec: 86_400 * 5,
      opsBeforeAuthored: [
        { kind: "close", deltaSec: 0, eventLagSec: 0, postUpdateLagSec: 0 },
        { kind: "reopen", deltaSec: 0, eventLagSec: 0, postUpdateLagSec: 0 },
        {
          kind: "merge",
          deltaSec: 0,
          mergeEventLagSec: 0,
          mergeCloseLagSec: -1,
          hasMergeClose: false,
          postUpdateLagSec: 0,
          closedAtUsesCloseEvent: false
        }
      ],
      opsAfterAuthored: [],
      inlineTimelines: false,
      postMergeTouchSec: 0
    });
  });

  // Pinned counterexample #5:
  // Post-snapshot ReopenedEvent in the same second as a +1s lagged ClosedEvent must not leak into persisted events.
  it("excludes a post-snapshot ReopenedEvent sharing the same second as a lagged ClosedEvent", async () => {
    await replayScenario({
      createdOffsetSec: -86_400 * 10,
      opsBeforeAuthored: [
        { kind: "close", deltaSec: 0, eventLagSec: 1, postUpdateLagSec: 0 }
      ],
      opsAfterAuthored: [
        { kind: "reopen", deltaSec: 0, eventLagSec: 0, postUpdateLagSec: 0 }
      ],
      inlineTimelines: false,
      postMergeTouchSec: 0
    });
  });

  // Negative invariant: genuinely impossible post-merge transitions still fail closed.
  it.each([
    [
      "ReopenedEvent after MergedEvent",
      [
        { id: "M1", kind: "merged" as const, at: "2026-10-01T12:00:00.000Z" },
        { id: "R1", kind: "reopened" as const, at: "2026-10-01T12:00:01.000Z" }
      ]
    ],
    [
      "multiple ClosedEvents after MergedEvent",
      [
        { id: "M1", kind: "merged" as const, at: "2026-10-01T12:00:00.000Z" },
        { id: "C1", kind: "closed" as const, at: "2026-10-01T12:00:00.000Z" },
        { id: "C2", kind: "closed" as const, at: "2026-10-01T12:00:01.000Z" }
      ]
    ]
  ])("still fails closed on corrupt %s", async (_label, corruptEvents) => {
    const db: DB = openDatabase(":memory:");
    db.prepare("INSERT INTO profiles(id,name,email) VALUES (?,?,?)").run(
      "profile1",
      "Sample",
      "sample@example.test"
    );
    const hosts = {
      kindFor: () => ({ kind: "github" as const, source: "auto" as const }),
      isEnabled: () => ({ enabled: true, source: "auto" as const })
    };
    const mergedAt = "2026-10-01T12:00:00.000Z";
    const record: ContributionRecord = {
      id: "PR_CORRUPT",
      repo: { ...repo },
      number: 99,
      mergedAt,
      mergedBy: identity.id,
      author: identity.id,
      lifecycle: {
        createdAt: "2026-10-01T11:00:00.000Z",
        updatedAt: "2026-10-01T12:00:05.000Z",
        closedAt: mergedAt,
        state: "MERGED",
        events: [],
        complete: false,
        cursor: null
      }
    };
    const provider: ContributionProvider = {
      verify: async () => identity,
      repositories: async () => ({
        nodes: [{ ...repo }],
        cursor: null,
        more: false,
        totalCount: 1
      }),
      organizations: async () => ({
        nodes: ["team-org"],
        cursor: null,
        more: false
      }),
      pulls: async () => ({
        nodes: [record],
        cursor: null,
        more: false,
        oldestUpdatedAt: mergedAt
      }),
      authored: async () => ({
        nodes: [record],
        cursor: null,
        more: false,
        totalCount: 1
      }),
      timelines: async () => [
        {
          id: record.id,
          events: corruptEvents,
          cursor: null,
          more: false,
          filteredCount: corruptEvents.length
        }
      ]
    };
    try {
      const service = new ContributionService(
        db,
        hosts,
        () => provider,
        async () => {}
      );
      const ledger = await service.syncLedger(scope, "automatic", ZONE);
      expect(ledger?.status).toBe("partial");
      expect(ledger?.issues[0]?.message).toContain(
        "state transition after its terminal merge event"
      );
    } finally {
      db.close();
    }
  });
});
