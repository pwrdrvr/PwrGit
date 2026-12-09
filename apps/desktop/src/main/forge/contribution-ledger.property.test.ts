import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { CONTRIBUTION_RETENTION_MS } from "./contribution-ledger";
import type { ContributionService } from "./contribution-service";
import {
  fakeGitHub,
  ledgerService,
  MINUTE,
  repos,
  scope,
  START,
  ZONE,
  type World
} from "./contribution-ledger.test-support";

/**
 * Model of the account ledger against a fake GitHub: merges land over time
 * (some a few minutes "late", as an API read can lag the merge), old PRs get
 * edited (moving them up the UPDATED_AT order), passes are cancelled part
 * way, and the clock jumps by minutes to months. The promise: after any
 * finished pass, the ledger holds exactly the viewer's visible merges inside
 * the coverage it reports, the newest coverage reaches the pass's instant,
 * and no top-up leaves a hole behind the previous sync.
 */

type Op =
  | { kind: "advance"; minutes: number }
  | { kind: "merge"; repo: number; byMe: boolean; lagMinutes: number }
  | { kind: "edit"; pick: number }
  | {
      kind: "sync";
      mode: "automatic" | "refresh" | "recheck" | "rebuild";
      cancelAfter: number | null;
    }
  | { kind: "backfill"; days: number };

async function replay(ops: Op[], repoCount: number) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  const world: World = { repos: repos(repoCount), merges: [], calls: {}, pushedAt: new Map() };
  // A stock of older merges, some before the first pass's 90 days.
  for (let index = 0; index < 12; index++) {
    const at = START - (index * 11 + 1) * 86_400_000;
    world.merges.push({
      id: `P${world.merges.length}`,
      repo: index % repoCount,
      mergedAt: at,
      visibleAt: at,
      updatedAt: at,
      byMe: index % 3 !== 0
    });
  }
  let cancelAt: number | null = null;
  let pauses = 0;
  const service = ledgerService(fakeGitHub(world), () => {
    if (cancelAt !== null && ++pauses === cancelAt) void service.cancelLedger(scope);
  });
  let lastSynced: string | null = null;
  for (const op of ops) {
    const now = Date.now();
    if (op.kind === "advance") vi.setSystemTime(now + op.minutes * MINUTE);
    else if (op.kind === "merge") {
      const mergedAt = now - op.lagMinutes * MINUTE;
      world.merges.push({
        id: `P${world.merges.length}`,
        repo: op.repo % repoCount,
        mergedAt,
        visibleAt: now,
        updatedAt: now,
        byMe: op.byMe
      });
    } else if (op.kind === "edit") {
      const merge = world.merges[op.pick % world.merges.length]!;
      if (merge.visibleAt <= now) merge.updatedAt = now;
    } else {
      cancelAt = op.kind === "sync" ? op.cancelAfter : null;
      pauses = 0;
      const ledger =
        op.kind === "backfill"
          ? await service.syncLedger(scope, "backfill", ZONE, {
              start: new Date(now - op.days * 86_400_000).toISOString(),
              end: new Date(now).toISOString()
            })
          : await service.syncLedger(scope, op.mode, ZONE);
      cancelAt = null;
      if (!ledger) continue; // cancelled
      check(world, ledger, now, op.kind === "backfill" ? undefined : lastSynced);
      if (op.kind !== "backfill" && ledger.syncedThrough) lastSynced = ledger.syncedThrough;
    }
  }
}

function check(
  world: World,
  ledger: NonNullable<Awaited<ReturnType<ContributionService["syncLedger"]>>>,
  now: number,
  /** undefined for a backfill, which fills the past and leaves the cursor. */
  previousSync: string | null | undefined
) {
  const floor = now - CONTRIBUTION_RETENTION_MS;
  const inCoverage = (at: number) =>
    ledger.coverage.some(
      (range) => Date.parse(range.start) <= at && at < Date.parse(range.end)
    );
  const truth = world.merges.filter(
    (merge) => merge.byMe && merge.visibleAt <= now && merge.mergedAt >= floor
  );
  const ids = ledger.records.map((record) => record.id);
  expect(new Set(ids).size, "no PR is stored twice").toBe(ids.length);
  // Retention trims on the next commit, so a row past the floor may linger;
  // no range shows it (1 year < 400 days). It must still be a real merge.
  const truthIds = new Set(
    world.merges.filter((merge) => merge.byMe && merge.visibleAt <= now).map((merge) => merge.id)
  );
  for (const record of ledger.records)
    expect(truthIds.has(record.id), `${record.id} is a real merge by the viewer`).toBe(true);
  // A merge counts once it was readable before the newest sync instant: a
  // past pass cannot have seen one that only appeared afterwards, and the next
  // top-up's 10-minute overlap is what picks a late one up.
  const synced = Date.parse(ledger.syncedThrough ?? "1970-01-01T00:00:00Z");
  const expected = truth
    .filter((merge) => inCoverage(merge.mergedAt) && merge.visibleAt < synced)
    .map((merge) => merge.id)
    .sort();
  expect(
    ids.filter((id) => expected.includes(id)).sort(),
    "every covered merge is saved"
  ).toEqual(expected);
  if (ledger.status !== "complete" || previousSync === undefined) return;
  expect(ledger.syncedThrough, "coverage reaches this pass").toBe(
    new Date(now).toISOString()
  );
  if (previousSync && Date.parse(previousSync) > floor)
    expect(inCoverage(Date.parse(previousSync) - 1), "no hole behind the last sync").toBe(true);
}

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("advance" as const), minutes: fc.oneof(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 60, max: 4_000 }), fc.integer({ min: 100_000, max: 700_000 })) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("merge" as const), repo: fc.nat(), byMe: fc.boolean(), lagMinutes: fc.integer({ min: 0, max: 8 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("edit" as const), pick: fc.nat() }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("sync" as const), mode: fc.constantFrom("automatic" as const, "refresh" as const, "recheck" as const, "rebuild" as const), cancelAfter: fc.option(fc.integer({ min: 1, max: 6 }), { freq: 4 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("backfill" as const), days: fc.integer({ min: 30, max: 500 }) }) }
);

const RUNS = Number(process.env["PWRGIT_PROPERTY_RUNS"] ?? 40);

describe("account ledger model", () => {
  it("keeps exactly the viewer's visible merges inside its reported coverage, with no hole behind a sync", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 4, maxLength: 24 }), fc.integer({ min: 1, max: 45 }), (ops, repoCount) =>
        replay([{ kind: "sync", mode: "automatic", cancelAfter: null }, ...ops], repoCount)
      ),
      { numRuns: RUNS }
    );
  }, RUNS * 200 + 10_000);

  const first: Op = { kind: "sync", mode: "automatic", cancelAfter: null };
  it("a sync after a cancelled top-up reaches now, not the cancelled pass's frozen end", () =>
    replay([first, { kind: "sync", mode: "automatic", cancelAfter: 1 }, { kind: "advance", minutes: 60 }, first], 1));

  it("a cancelled pass resumed after it aged out of retention still syncs up to now", () =>
    replay([first, { kind: "sync", mode: "automatic", cancelAfter: 1 }, { kind: "advance", minutes: 576_000 }, first], 1));
});
