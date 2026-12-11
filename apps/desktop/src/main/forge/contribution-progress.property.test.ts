import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aggregateAuthorFlow,
  type ContributionCollectionStage,
  type ContributionEvent,
  type ContributionIdentity,
  type ContributionLedger,
  type ContributionProgress,
  type ContributionRecord,
  type ContributionRepo
} from "@pwrgit/shared";
import { openDatabase, type DB } from "../persistence/db";
import { ContributionService } from "./contribution-service";
import type { ContributionProvider } from "./github/contribution-provider";

const RUNS = Number(process.env["PWRGIT_PROPERTY_RUNS"] || 30);
const ZONE = "America/New_York";
const NOW_ISO = "2026-10-15T16:00:00.000Z";
const identity: ContributionIdentity = {
  id: "U1",
  login: "sample-user",
  host: "github.com"
};
const scope = { profileId: "profile1", host: "github.com", viewerId: "U1" };

type AuthoredSpec = {
  id: string;
  repoIndex: number;
  external: boolean;
  state: "OPEN" | "CLOSED" | "MERGED";
  oldFrozenClosed: boolean;
  extraReopenPairs: number;
  inlineDrift: boolean;
};

function makeRepo(id: string, external: boolean): ContributionRepo {
  return {
    id,
    path: `${external ? "ext-org" : "team-org"}/${id.toLowerCase()}`,
    owner: external ? "ext-org" : "team-org",
    ownerId: external ? "O_EXT" : "O_TEAM",
    ownerKind: "organization",
    visibility: "PRIVATE",
    archived: false,
    fork: false
  };
}

function buildAuthoredFixture(
  spec: AuthoredSpec,
  affiliatedRepos: ContributionRepo[],
  externalRepos: ContributionRepo[],
  index: number
): {
  baseRecord: ContributionRecord;
  events: ContributionEvent[];
} {
  const repo = spec.external
    ? externalRepos[spec.repoIndex % externalRepos.length]!
    : affiliatedRepos[spec.repoIndex % affiliatedRepos.length]!;
  if (spec.oldFrozenClosed) {
    const createdAt = "2025-01-10T12:00:00.000Z";
    const updatedAt = "2025-02-10T12:00:00.000Z";
    return {
      baseRecord: {
        id: spec.id,
        repo,
        number: index + 1,
        mergedAt: null,
        mergedBy: null,
        author: identity.id,
        lifecycle: {
          createdAt,
          updatedAt,
          closedAt: updatedAt,
          state: "CLOSED",
          events: [],
          complete: false,
          cursor: null
        }
      },
      events: [{ id: `${spec.id}_c0`, kind: "closed", at: updatedAt }]
    };
  }
  const baseMs = Date.parse("2026-09-01T12:00:00.000Z") + index * 60_000;
  const createdAt = new Date(baseMs).toISOString();
  const events: ContributionEvent[] = [];
  let cursorMs = baseMs + 10_000;
  for (let pair = 0; pair < spec.extraReopenPairs; pair++) {
    events.push({
      id: `${spec.id}_c${pair}`,
      kind: "closed",
      at: new Date(cursorMs).toISOString()
    });
    cursorMs += 1_000;
    events.push({
      id: `${spec.id}_r${pair}`,
      kind: "reopened",
      at: new Date(cursorMs).toISOString()
    });
    cursorMs += 1_000;
  }
  if (spec.state === "CLOSED") {
    events.push({
      id: `${spec.id}_closed`,
      kind: "closed",
      at: new Date(cursorMs).toISOString()
    });
    cursorMs += 1_000;
  } else if (spec.state === "MERGED") {
    events.push({
      id: `${spec.id}_merged`,
      kind: "merged",
      at: new Date(cursorMs).toISOString()
    });
    cursorMs += 1_000;
  }
  const lastEventAt = events.at(-1)?.at ?? createdAt;
  const updatedAt = new Date(Date.parse(lastEventAt) + 1_000).toISOString();
  const mergedAt = spec.state === "MERGED" ? lastEventAt : null;
  const closedAt = spec.state === "OPEN" ? null : lastEventAt;
  return {
    baseRecord: {
      id: spec.id,
      repo,
      number: index + 1,
      mergedAt,
      mergedBy: mergedAt ? identity.id : null,
      author: identity.id,
      lifecycle: {
        createdAt,
        updatedAt,
        closedAt,
        state: spec.state,
        events: [],
        complete: false,
        cursor: null
      }
    },
    events
  };
}

function createServiceHarness(opts: {
  affiliatedCount: number;
  externalCount: number;
  authoredSpecs: AuthoredSpec[];
  inlineTimelines: boolean;
  repoPageSize?: number;
  authoredPageSize?: number;
}) {
  const db: DB = openDatabase(":memory:");
  db.prepare("INSERT INTO profiles(id,name,email) VALUES (?,?,?)").run(
    "profile1",
    "Work",
    "sample@example.test"
  );
  const affiliatedRepos = Array.from({ length: opts.affiliatedCount }, (_, i) =>
    makeRepo(`R${String(i).padStart(3, "0")}`, false)
  );
  const externalRepos = Array.from({ length: opts.externalCount }, (_, i) =>
    makeRepo(`E${String(i).padStart(3, "0")}`, true)
  );
  const authoredFixtures = opts.authoredSpecs.map((spec, i) => ({
    spec,
    ...buildAuthoredFixture(spec, affiliatedRepos, externalRepos, i)
  }));
  const byId = new Map(
    authoredFixtures.map((entry) => [entry.baseRecord.id, entry])
  );
  const repoPageSize = opts.repoPageSize ?? 25;
  const authoredPageSize = opts.authoredPageSize ?? 5;
  const calls = {
    repositories: 0,
    organizations: 0,
    authored: 0,
    pulls: 0,
    firstMergedPages: 0,
    timelines: 0,
    timelinePrIds: [] as string[]
  };
  const cloneRecord = (
    record: ContributionRecord,
    inlineEvents?: {
      events: ContributionEvent[];
      cursor: string | null;
      expected: number;
    }
  ): ContributionRecord => ({
    ...record,
    repo: { ...record.repo },
    ...(record.lifecycle
      ? {
          lifecycle: {
            ...record.lifecycle,
            events: inlineEvents
              ? inlineEvents.events.map((event) => ({ ...event }))
              : [],
            cursor: inlineEvents ? inlineEvents.cursor : null,
            ...(inlineEvents ? { expected: inlineEvents.expected } : {})
          }
        }
      : {})
  });
  const provider: ContributionProvider = {
    verify: async () => identity,
    repositories: async (_id, cursor) => {
      calls.repositories++;
      const offset = cursor ? Number(cursor) : 0;
      const slice = affiliatedRepos.slice(offset, offset + repoPageSize);
      const next = offset + slice.length;
      return {
        nodes: slice.map((repo) => ({ ...repo })),
        cursor: next < affiliatedRepos.length ? String(next) : null,
        more: next < affiliatedRepos.length,
        totalCount: affiliatedRepos.length
      };
    },
    organizations: async () => {
      calls.organizations++;
      return { nodes: ["team-org"], cursor: null, more: false };
    },
    pulls: async (_id, target) => {
      calls.pulls++;
      const matching = authoredFixtures
        .filter(
          (entry) =>
            entry.baseRecord.repo.id === target.id &&
            entry.baseRecord.mergedAt !== null
        )
        .map((entry) => cloneRecord(entry.baseRecord));
      return {
        nodes: matching,
        cursor: null,
        more: false,
        oldestUpdatedAt: matching.at(-1)?.lifecycle?.updatedAt ?? null
      };
    },
    firstMergedPages: async (_id, batch) => {
      calls.firstMergedPages++;
      return new Map(
        batch.map((target) => {
          const matching = authoredFixtures
            .filter(
              (entry) =>
                entry.baseRecord.repo.id === target.id &&
                entry.baseRecord.mergedAt !== null
            )
            .map((entry) => cloneRecord(entry.baseRecord));
          return [
            target.id,
            {
              nodes: matching,
              cursor: null,
              more: false,
              oldestUpdatedAt: matching.at(-1)?.lifecycle?.updatedAt ?? null
            }
          ];
        })
      );
    },
    authored: async (_id, cursor, _signal, recentFirst) => {
      calls.authored++;
      const offset = cursor ? Number(cursor) : 0;
      const slice = authoredFixtures.slice(offset, offset + authoredPageSize);
      const next = offset + slice.length;
      const nodes = slice.map((entry) => {
        if (!opts.inlineTimelines) return cloneRecord(entry.baseRecord);
        if (entry.spec.inlineDrift && !entry.spec.oldFrozenClosed) {
          // Simulate a drifted inline timeline (e.g. missing final transition)
          // while keeping filteredCount consistent with nodes so service reconciliation catches it.
          const driftedEvents = entry.events.slice(0, Math.max(0, entry.events.length - 1));
          return cloneRecord(entry.baseRecord, {
            events: driftedEvents,
            cursor: null,
            expected: driftedEvents.length
          });
        }
        const firstTen = entry.events.slice(0, 10);
        const more = entry.events.length > 10;
        return cloneRecord(entry.baseRecord, {
          events: firstTen,
          cursor: more ? "10" : null,
          expected: entry.events.length
        });
      });
      return {
        nodes,
        cursor: next < authoredFixtures.length ? String(next) : null,
        more: next < authoredFixtures.length,
        totalCount: authoredFixtures.length,
        ...(recentFirst
          ? {
              oldestUpdatedAt:
                slice.at(-1)?.baseRecord.lifecycle?.updatedAt ?? null
            }
          : {})
      };
    },
    timelines: async (_id, records) => {
      calls.timelines++;
      return records.map((record) => {
        calls.timelinePrIds.push(record.id);
        const entry = byId.get(record.id)!;
        const offset = record.lifecycle?.cursor
          ? Number(record.lifecycle.cursor)
          : 0;
        const slice = entry.events.slice(offset, offset + 100);
        const next = offset + slice.length;
        return {
          id: record.id,
          events: slice.map((event) => ({ ...event })),
          cursor: next < entry.events.length ? String(next) : null,
          more: next < entry.events.length,
          filteredCount: entry.events.length
        };
      });
    }
  };
  const hosts = {
    kindFor: () => ({ kind: "github" as const, source: "auto" as const }),
    isEnabled: () => ({ enabled: true, source: "auto" as const })
  };
  const service = new ContributionService(
    db,
    hosts,
    () => provider,
    async () => {
      vi.setSystemTime(new Date(Date.now() + 1_000));
    }
  );
  return { db, service, calls };
}

describe("contribution progress, initial batching, and inline timeline properties", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW_ISO));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("batches initial repo pulls in O(N/20), eliminates timelines() for <=10-event PRs, and matches non-inline oracle", async () => {
    const specArb = fc
      .record({
        repoIndex: fc.integer({ min: 0, max: 100 }),
        external: fc.boolean(),
        state: fc.constantFrom<"OPEN" | "CLOSED" | "MERGED">(
          "OPEN",
          "CLOSED",
          "MERGED"
        ),
        oldFrozenClosed: fc.boolean(),
        extraReopenPairs: fc.constantFrom(0, 1, 6), // 6 pairs => 12-13 events (>10, exercises page 2 continuation)
        inlineDrift: fc.boolean()
      })
      .map((item) => ({
        ...item,
        id: "A_0",
        // Only trigger inlineDrift when there's at least one event to drop so state mismatches cleanly.
        inlineDrift:
          item.inlineDrift && !item.oldFrozenClosed && item.state !== "OPEN"
      }));

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 25, max: 65 }),
        fc.integer({ min: 1, max: 6 }),
        fc.array(specArb, { minLength: 1, maxLength: 16 }),
        async (affiliatedCount, externalCount, rawSpecs) => {
          const specs = rawSpecs.map((spec, idx) => ({
            ...spec,
            id: `A_${idx}`
          }));
          const inline = createServiceHarness({
            affiliatedCount,
            externalCount,
            authoredSpecs: specs,
            inlineTimelines: true
          });
          const oracle = createServiceHarness({
            affiliatedCount,
            externalCount,
            authoredSpecs: specs,
            inlineTimelines: false
          });
          try {
            vi.setSystemTime(new Date(NOW_ISO));
            const actual = await inline.service.syncLedger(
              scope,
              "automatic",
              ZONE
            );
            vi.setSystemTime(new Date(NOW_ISO));
            const expected = await oracle.service.syncLedger(
              scope,
              "automatic",
              ZONE
            );
            expect(actual?.status).toBe("complete");
            expect(expected?.status).toBe("complete");
            expect(actual?.progress).toBeNull();

            // Scaling bound: initial repo pulls use 20-repo batching, never 1-per-repo.
            const repoRequests =
              inline.calls.firstMergedPages + inline.calls.pulls;
            expect(repoRequests).toBeLessThanOrEqual(
              Math.ceil(affiliatedCount / 20)
            );
            expect(inline.calls.firstMergedPages).toBeGreaterThanOrEqual(
              Math.floor(affiliatedCount / 20)
            );

            // Inline timeline elimination: timelines() only fetches >10-event PRs or drifted fallbacks.
            const expectedFallbackIds = specs
              .filter(
                (spec) =>
                  !spec.oldFrozenClosed &&
                  (spec.extraReopenPairs * 2 + (spec.state === "OPEN" ? 0 : 1) >
                    10 ||
                    spec.inlineDrift)
              )
              .map((spec) => spec.id)
              .sort();
            expect([...inline.calls.timelinePrIds].sort()).toEqual(
              expectedFallbackIds
            );
            if (expectedFallbackIds.length === 0) {
              expect(inline.calls.timelines).toBe(0);
            }

            // Oracle equivalence: final records and authored flow match non-inline collection exactly.
            const normalize = (ledger: ContributionLedger) =>
              [...ledger.records]
                .sort((a, b) => a.id.localeCompare(b.id))
                .map((row) => ({
                  id: row.id,
                  repoId: row.repo.id,
                  mergedAt: row.mergedAt,
                  state: row.lifecycle?.state,
                  complete: row.lifecycle?.complete,
                  frozenState: row.lifecycle?.frozenState,
                  events: row.lifecycle?.events ?? []
                }));
            expect(normalize(actual!)).toEqual(normalize(expected!));
            const window = {
              startDate: "2026-07-17",
              endDate: "2026-10-15",
              timezone: ZONE,
              start: actual!.coveredFrom!,
              end: actual!.syncedThrough!
            };
            expect(
              aggregateAuthorFlow(actual!.records, identity.id, window)
            ).toEqual(
              aggregateAuthorFlow(expected!.records, identity.id, window)
            );
          } finally {
            inline.db.close();
            oracle.db.close();
          }
        }
      ),
      { numRuns: RUNS }
    );
  });

  it("reports monotonic, bounded, stage-accurate progress across every checkpoint (including external repos)", async () => {
    const stageOrder = (
      recentFirst: boolean
    ): ContributionCollectionStage[] =>
      recentFirst
        ? ["discovering", "repositories", "authored", "timelines"]
        : ["discovering", "authored", "repositories", "timelines"];

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 45 }),
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 2, max: 14 }),
        fc.boolean(),
        async (affiliatedCount, externalCount, authoredCount, forceMultiPageTimeline) => {
          const specs: AuthoredSpec[] = Array.from(
            { length: authoredCount },
            (_, i) => ({
              id: `PR_${i}`,
              repoIndex: i,
              external: i % 2 === 0,
              state: i % 3 === 0 ? "MERGED" : i % 3 === 1 ? "OPEN" : "CLOSED",
              oldFrozenClosed: false,
              extraReopenPairs: forceMultiPageTimeline && i === 0 ? 6 : 0,
              inlineDrift: false
            })
          );
          const harness = createServiceHarness({
            affiliatedCount,
            externalCount,
            authoredSpecs: specs,
            inlineTimelines: true,
            repoPageSize: 15,
            authoredPageSize: 4
          });
          try {
            const observed: {
              progress: ContributionProgress | null;
              repoIndex: number;
              repoCount: number | null;
              accessibleComplete: boolean;
            }[] = [];
            const ledgerStore = (
              harness.service as unknown as {
                ledger: {
                  saveCheckpoint: (...args: unknown[]) => void;
                  read: (
                    s: typeof scope,
                    running: boolean
                  ) => ContributionLedger | null;
                };
              }
            ).ledger;
            const origSave = ledgerStore.saveCheckpoint.bind(ledgerStore);
            ledgerStore.saveCheckpoint = (...args: unknown[]) => {
              origSave(...args);
              const live = ledgerStore.read(scope, true);
              if (live) {
                observed.push({
                  progress: live.progress ?? null,
                  repoIndex: live.repoIndex,
                  repoCount: live.repoCount,
                  accessibleComplete: live.accessibleComplete
                });
              }
            };

            const finalLedger = await harness.service.syncLedger(
              scope,
              "automatic",
              ZONE
            );
            expect(finalLedger?.status).toBe("complete");
            expect(finalLedger?.progress).toBeNull();
            expect(finalLedger?.repoIndex).toBe(affiliatedCount);
            expect(finalLedger?.repoCount).toBe(affiliatedCount);

            const verifyOrder = (
              steps: typeof observed,
              recentFirst: boolean
            ) => {
              const order = stageOrder(recentFirst);
              let maxStageIdx = -1;
              let lastCompletedInStage = -1;
              const seen = new Set<ContributionCollectionStage>();
              for (const step of steps) {
                if (step.repoCount !== null) {
                  expect(step.repoIndex).toBeLessThanOrEqual(step.repoCount);
                }
                if (step.accessibleComplete) {
                  expect(step.progress).toBeNull();
                  continue;
                }
                expect(step.progress).not.toBeNull();
                const progress = step.progress!;
                seen.add(progress.stage);
                expect(progress.completed).toBeGreaterThanOrEqual(0);
                if (progress.total !== null) {
                  expect(progress.completed).toBeLessThanOrEqual(progress.total);
                }
                const stageIdx = order.indexOf(progress.stage);
                expect(stageIdx).toBeGreaterThanOrEqual(maxStageIdx);
                if (stageIdx > maxStageIdx) {
                  maxStageIdx = stageIdx;
                  lastCompletedInStage = progress.completed;
                } else {
                  expect(progress.completed).toBeGreaterThanOrEqual(
                    lastCompletedInStage
                  );
                  lastCompletedInStage = progress.completed;
                }
              }
              return seen;
            };

            const seenInitial = verifyOrder(observed, false);
            expect(seenInitial.has("discovering")).toBe(true);
            expect(seenInitial.has("authored")).toBe(true);
            expect(seenInitial.has("repositories")).toBe(true);
            if (forceMultiPageTimeline) {
              expect(seenInitial.has("timelines")).toBe(true);
            }

            // Follow-up refresh (recentFirst=true) also progresses monotonically in recentFirst stage order.
            observed.length = 0;
            vi.setSystemTime(new Date(Date.now() + 5 * 60_000));
            const refreshed = await harness.service.syncLedger(
              scope,
              "refresh",
              ZONE
            );
            expect(refreshed?.status).toBe("complete");
            expect(refreshed?.progress).toBeNull();
            verifyOrder(observed, true);
          } finally {
            harness.db.close();
          }
        }
      ),
      { numRuns: RUNS }
    );
  });

  it("skips dormant repositories (pushedAt before window start or null), batches scattered active repos in O(active/20), and reports active progress total", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 40, max: 100 }),
        fc.integer({ min: 1, max: 25 }),
        fc.integer({ min: 0, max: 10_000 }),
        async (dormantCount, activeCount, shuffleSeed) => {
          vi.setSystemTime(new Date(NOW_ISO));
          // 90-day window starting 2026-07-17 America/New_York = 2026-07-17T04:00:00.000Z.
          const windowStartMs = Date.parse("2026-07-17T04:00:00.000Z");
          const allRepos: ContributionRepo[] = [];
          const activeIds = new Set<string>();
          const dormantIds = new Set<string>();
          for (let i = 0; i < dormantCount; i++) {
            const id = `D_${String(i).padStart(3, "0")}`;
            dormantIds.add(id);
            allRepos.push({
              ...makeRepo(id, false),
              pushedAt:
                i % 3 === 0
                  ? null
                  : new Date(windowStartMs - (i + 2) * 86_400_000).toISOString()
            });
          }
          for (let i = 0; i < activeCount; i++) {
            const id = `A_${String(i).padStart(3, "0")}`;
            activeIds.add(id);
            allRepos.push({
              ...makeRepo(id, false),
              // First active repo tests the 60s skew safety margin (30s before window.start).
              pushedAt:
                i === 0
                  ? new Date(windowStartMs - 30_000).toISOString()
                  : new Date(windowStartMs + i * 3_600_000).toISOString()
            });
          }
          // Deterministically interleave dormant and active repos so active repos are scattered.
          allRepos.sort((a, b) => {
            const ha = (a.id.charCodeAt(0) * 31 + a.id.charCodeAt(4) * 17 + shuffleSeed) % 997;
            const hb = (b.id.charCodeAt(0) * 31 + b.id.charCodeAt(4) * 17 + shuffleSeed) % 997;
            return ha - hb || a.id.localeCompare(b.id);
          });

          const mergesByRepo = new Map<string, ContributionRecord[]>();
          for (const repo of allRepos) {
            if (!activeIds.has(repo.id)) continue;
            const mergedAt = "2026-09-20T12:00:00.000Z";
            mergesByRepo.set(repo.id, [
              {
                id: `M_${repo.id}`,
                repo,
                number: 1,
                mergedAt,
                mergedBy: identity.id,
                author: "U_OTHER"
              }
            ]);
          }

          const runWith = async (stripPushedAt: boolean) => {
            const db: DB = openDatabase(":memory:");
            db.prepare("INSERT INTO profiles(id,name,email) VALUES (?,?,?)").run(
              "profile1",
              "Work",
              "sample@example.test"
            );
            const queriedRepoIds: string[] = [];
            let pullCalls = 0;
            let batchCalls = 0;
            const repoStageTotals: (number | null)[] = [];
            const provider: ContributionProvider = {
              verify: async () => identity,
              repositories: async (_id, cursor) => {
                const offset = cursor ? Number(cursor) : 0;
                const slice = allRepos.slice(offset, offset + 50).map((repo) => {
                  if (!stripPushedAt) return { ...repo };
                  const { pushedAt: _drop, ...rest } = repo;
                  return rest;
                });
                const next = offset + slice.length;
                return {
                  nodes: slice,
                  cursor: next < allRepos.length ? String(next) : null,
                  more: next < allRepos.length,
                  totalCount: allRepos.length
                };
              },
              organizations: async () => ({
                nodes: ["team-org"],
                cursor: null,
                more: false
              }),
              pulls: async (_id, target) => {
                pullCalls++;
                queriedRepoIds.push(target.id);
                const nodes = mergesByRepo.get(target.id) ?? [];
                return {
                  nodes,
                  cursor: null,
                  more: false,
                  oldestUpdatedAt: nodes[0]?.mergedAt ?? null
                };
              },
              firstMergedPages: async (_id, batch) => {
                batchCalls++;
                return new Map(
                  batch.map((target) => {
                    queriedRepoIds.push(target.id);
                    const nodes = mergesByRepo.get(target.id) ?? [];
                    return [
                      target.id,
                      {
                        nodes,
                        cursor: null,
                        more: false,
                        oldestUpdatedAt: nodes[0]?.mergedAt ?? null
                      }
                    ];
                  })
                );
              },
              authored: async () => ({
                nodes: [],
                cursor: null,
                more: false,
                totalCount: 0
              }),
              timelines: async () => []
            };
            const hosts = {
              kindFor: () => ({ kind: "github" as const, source: "auto" as const }),
              isEnabled: () => ({ enabled: true, source: "auto" as const })
            };
            const service = new ContributionService(
              db,
              hosts,
              () => provider,
              async () => {
                vi.setSystemTime(new Date(Date.now() + 1_000));
              }
            );
            const ledgerStore = (
              service as unknown as {
                ledger: {
                  saveCheckpoint: (...args: unknown[]) => void;
                  read: (
                    s: typeof scope,
                    running: boolean
                  ) => ContributionLedger | null;
                };
              }
            ).ledger;
            const origSave = ledgerStore.saveCheckpoint.bind(ledgerStore);
            ledgerStore.saveCheckpoint = (...args: unknown[]) => {
              origSave(...args);
              const live = ledgerStore.read(scope, true);
              if (live?.progress?.stage === "repositories") {
                repoStageTotals.push(live.progress.total);
              }
            };
            try {
              vi.setSystemTime(new Date(NOW_ISO));
              const ledger = await service.syncLedger(scope, "automatic", ZONE);
              return {
                ledger,
                queriedRepoIds,
                repoRequests: pullCalls + batchCalls,
                repoStageTotals
              };
            } finally {
              db.close();
            }
          };

          const actual = await runWith(false);
          const oracle = await runWith(true);
          expect(actual.ledger?.status).toBe("complete");
          expect(oracle.ledger?.status).toBe("complete");

          // Zero dormant repos are ever queried; all scattered active repos are batched in O(active/20).
          for (const id of actual.queriedRepoIds) {
            expect(dormantIds.has(id)).toBe(false);
          }
          expect([...actual.queriedRepoIds].sort()).toEqual([...activeIds].sort());
          expect(actual.repoRequests).toBeLessThanOrEqual(
            Math.ceil(activeCount / 20)
          );

          // Progress total during repository scan reflects only active repos, never dormant ones.
          for (const total of actual.repoStageTotals) {
            expect(total).toBe(activeCount);
          }

          // Oracle equivalence: final collected records match full unskipped scan identically.
          expect(
            actual.ledger!.records.map((r) => r.id).sort()
          ).toEqual(oracle.ledger!.records.map((r) => r.id).sort());
        }
      ),
      { numRuns: RUNS }
    );
  });
});
