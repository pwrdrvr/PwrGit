import fc from "fast-check";
import type { WorktreeState } from "@pwrgit/shared";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../persistence/db";
import {
  ACTIVE_STATUS_GAP_FACTOR,
  StatusCostBudget,
  VISIBLE_STATUS_GAP_FACTOR
} from "./status-cost-budget";
import {
  UNFOCUSED_STALE_FACTOR,
  VISIBLE_BATCH,
  VISIBLE_STALE_MS,
  VisibleWorktreeRefresher
} from "./visible-refresh";

/**
 * Rule: a background `git status` read of a checkout never comes sooner after
 * the previous one than that read's measured cost allows. A 16s status on a
 * row that is merely on screen must not run every 30s (a third of a core,
 * forever); a cheap one still refreshes on the ordinary 30s clock.
 */

const REPOS = ["a", "b"] as const;
const WORKTREES = { a: ["a1", "a2"], b: ["b1"] } as const;
const ALL = ["a1", "a2", "b1"] as const;

type Step =
  | { kind: "advance"; ms: number }
  | { kind: "tick" }
  | { kind: "focus"; focused: boolean }
  | { kind: "move"; repo: (typeof REPOS)[number] }
  | { kind: "cost"; worktree: (typeof ALL)[number]; ms: number }
  | { kind: "show"; ids: (typeof ALL)[number][] };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 1, max: 120_000 }) }) },
  { weight: 6, arbitrary: fc.constant({ kind: "tick" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("focus" as const), focused: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("move" as const), repo: fc.constantFrom(...REPOS) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("cost" as const),
      worktree: fc.constantFrom(...ALL),
      // From a 20ms status to a 30s monorepo status.
      ms: fc.oneof(fc.integer({ min: 1, max: 200 }), fc.integer({ min: 1_000, max: 30_000 }))
    })
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("show" as const), ids: fc.subarray([...ALL]) }) }
);

function state(id: string, at: number): WorktreeState {
  return {
    worktreeId: id,
    branch: "main",
    head: "abc",
    hasUpstream: true,
    ahead: 0,
    behind: 0,
    dirty: 0,
    behindDefault: 0,
    defaultBranch: "main",
    mergedIntoDefault: false,
    divergedFromDefault: false,
    isDefaultBranch: true,
    updatedAt: new Date(at).toISOString()
  };
}

describe("VisibleWorktreeRefresher status cost budget", () => {
  it("never re-reads a checkout faster than its last status cost allows", async () => {
    // The rows never change, so one database serves every run: migrating a
    // fresh one per run cost ~85ms each on Windows CI and timed the test out.
    const db = openDatabase(":memory:");
    db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p', 'p', 'p@example.com')").run();
    for (const repo of REPOS) {
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, 'p', ?, ?)")
        .run(repo, repo, `/r/${repo}`);
      for (const id of WORKTREES[repo]) {
        db.prepare("INSERT INTO worktrees (id, repo_id, branch, path) VALUES (?, ?, 'main', ?)")
          .run(id, repo, `/r/${repo}/${id}`);
      }
    }
    try {
      await fc.assert(
        fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 80 }), async (steps) => {
          let clock = 10_000_000;
          let focused = true;
          const stamps = new Map<string, number>();
          const cache = new Map<string, WorktreeState>();
          // What the next status of each checkout will cost, and what the last
          // one did (the tracker records it as the read completes).
          const nextCost = new Map<string, number>();
          const measured = new Map<string, number>();
          // Model: last read time and cost, and whether its refs moved since.
          const lastRead = new Map<string, { at: number; costMs: number; focused: boolean }>();
          const movedSince = new Set<string>();
          for (const id of ALL) cache.set(id, state(id, clock));

          const refresher = new VisibleWorktreeRefresher({
            db,
            state: {
              getCached: (id) => cache.get(id) ?? null,
              compute: (id) => {
                const prev = lastRead.get(id);
                if (prev !== undefined) {
                  const gap = clock - prev.at;
                  // Every read, moved or not, respects the moved-row budget.
                  expect(gap).toBeGreaterThanOrEqual(prev.costMs * ACTIVE_STATUS_GAP_FACTOR);
                  if (!movedSince.has(id) && focused) {
                    expect(gap).toBeGreaterThanOrEqual(
                      Math.max(VISIBLE_STALE_MS, prev.costMs * VISIBLE_STATUS_GAP_FACTOR)
                    );
                  }
                  if (!movedSince.has(id) && !focused) {
                    expect(gap).toBeGreaterThanOrEqual(
                      Math.max(VISIBLE_STALE_MS, prev.costMs * VISIBLE_STATUS_GAP_FACTOR) *
                        UNFOCUSED_STALE_FACTOR
                    );
                  }
                }
                const costMs = nextCost.get(id) ?? 20;
                measured.set(id, costMs);
                lastRead.set(id, { at: clock, costMs, focused });
                movedSince.delete(id);
                const fresh = state(id, clock);
                cache.set(id, fresh);
                return Promise.resolve(fresh);
              }
            },
            emit: { worktreeChanged: () => {}, graphChanged: () => {}, repoChanged: () => {} },
            isFocused: () => focused,
            now: () => clock,
            statusCostMs: (id) => measured.get(id) ?? null,
            fingerprint: (repoPath) => String(stamps.get(repoPath) ?? 0)
          });
          refresher.report(1, [...ALL]);

          for (const step of steps) {
            switch (step.kind) {
              case "advance": clock += step.ms; break;
              case "tick": await refresher.tick(); break;
              case "focus": focused = step.focused; break;
              case "move": {
                const path = `/r/${step.repo}`;
                stamps.set(path, (stamps.get(path) ?? 0) + 1);
                for (const id of WORKTREES[step.repo]) movedSince.add(id);
                break;
              }
              case "cost": nextCost.set(step.worktree, step.ms); break;
              case "show": refresher.report(1, step.ids); break;
            }
          }
        }),
        { numRuns: 300 }
      );
    } finally {
      db.close();
    }
  });

  it("still reads a cheap checkout on the ordinary stale clock", async () => {
    const db = openDatabase(":memory:");
    db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p', 'p', 'p@example.com')").run();
    db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('a', 'p', 'a', '/r/a')").run();
    db.prepare("INSERT INTO worktrees (id, repo_id, branch, path) VALUES ('a1', 'a', 'main', '/r/a/a1')").run();
    let clock = 10_000_000;
    const start = clock;
    const reads: number[] = [];
    const refresher = new VisibleWorktreeRefresher({
      db,
      state: {
        getCached: () => state("a1", reads.at(-1) ?? start),
        compute: () => {
          reads.push(clock);
          return Promise.resolve(state("a1", clock));
        }
      },
      emit: { worktreeChanged: () => {}, graphChanged: () => {}, repoChanged: () => {} },
      isFocused: () => true,
      now: () => clock,
      statusCostMs: () => 50,
      fingerprint: () => "0"
    });
    try {
      refresher.report(1, ["a1"]);
      for (let i = 0; i < 24; i++) {
        clock += 5_000;
        await refresher.tick();
      }
      // 2 minutes of 5s rounds: one read per 30s stale window.
      expect(reads).toHaveLength(4);
    } finally {
      db.close();
    }
  });

  it("holds a moved slow checkout back, then reads it on the moved-row gap", async () => {
    const db = openDatabase(":memory:");
    db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p', 'p', 'p@example.com')").run();
    db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('a', 'p', 'a', '/r/a')").run();
    db.prepare("INSERT INTO worktrees (id, repo_id, branch, path) VALUES ('a1', 'a', 'main', '/r/a/a1')").run();
    let clock = 10_000_000;
    let stamp = 0;
    let last = clock - VISIBLE_STALE_MS;
    const reads: number[] = [];
    const refresher = new VisibleWorktreeRefresher({
      db,
      state: {
        getCached: () => state("a1", last),
        compute: () => {
          reads.push(clock);
          last = clock;
          return Promise.resolve(state("a1", clock));
        }
      },
      emit: { worktreeChanged: () => {}, graphChanged: () => {}, repoChanged: () => {} },
      isFocused: () => true,
      now: () => clock,
      // Unmeasured until the first read, as after a launch.
      statusCostMs: () => (reads.length === 0 ? null : 16_000),
      fingerprint: () => String(stamp)
    });
    try {
      refresher.report(1, ["a1"]);
      await refresher.tick(); // seeds the fingerprint and reads once
      expect(reads).toEqual([clock]);
      const first = clock;

      stamp += 1; // an agent fetched
      clock += 5_000;
      await refresher.tick();
      expect(reads).toHaveLength(1); // 16s × 10 has not passed

      // Later rounds see no new move, but the held-back one still counts.
      while (clock - first < 16_000 * ACTIVE_STATUS_GAP_FACTOR) {
        clock += 5_000;
        await refresher.tick();
      }
      expect(reads).toHaveLength(2);
      expect(reads[1]! - first).toBeLessThan(16_000 * VISIBLE_STATUS_GAP_FACTOR);
    } finally {
      db.close();
    }
  });
});

describe("VisibleWorktreeRefresher liveness and wall-clock steps", () => {
  const seedRows = (db: ReturnType<typeof openDatabase>, ids: readonly string[]): void => {
    db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p', 'p', 'p@example.com')").run();
    db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('a', 'p', 'a', '/r/a')").run();
    for (const id of ids) {
      db.prepare("INSERT INTO worktrees (id, repo_id, branch, path) VALUES (?, 'a', 'main', ?)")
        .run(id, `/r/a/${id}`);
    }
  };

  // Rule: pacing delays a visible row, it never strands it. Each row is read
  // again within its stale-or-cost window (plus one 5s round), measured in
  // elapsed time. A wall clock that steps back by s stretches that wait by
  // at most min(s, window): a stamp the clock fell behind is dropped, so a
  // big step means an immediate read, never a wait for the clock to catch up.
  it("reads every visible row within its window, across backward clock steps", async () => {
    const ids = ["w0", "w1", "w2", "w3"] as const;
    const db = openDatabase(":memory:");
    seedRows(db, ids);
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.oneof(fc.constant(null), fc.integer({ min: 1, max: 1_000 })), {
            minLength: ids.length,
            maxLength: ids.length
          }),
          fc.boolean(),
          // Ticks (of the 360 in 30 minutes) at which the wall clock steps back.
          fc.array(fc.record({ tick: fc.integer({ min: 1, max: 359 }), backMs: fc.integer({ min: 1, max: 7_200_000 }) }), {
            maxLength: 3
          }),
          async (costs, focused, steps) => {
            // A real wall clock (Dec 2026): steps back of up to 2h stay after 1970.
            let wall = Date.UTC(2026, 11, 10);
            let elapsed = 0;
            const cache = new Map<string, WorktreeState>();
            const measured = new Map<string, number>();
            const reads = new Map<string, number[]>(ids.map((id) => [id, [0]]));
            for (const id of ids) cache.set(id, state(id, wall));
            const refresher = new VisibleWorktreeRefresher({
              db,
              state: {
                getCached: (id) => cache.get(id) ?? null,
                compute: (id) => {
                  const cost = costs[ids.indexOf(id as (typeof ids)[number])];
                  if (cost !== null && cost !== undefined) measured.set(id, cost);
                  reads.get(id)!.push(elapsed);
                  const fresh = state(id, wall);
                  cache.set(id, fresh);
                  return Promise.resolve(fresh);
                }
              },
              emit: { worktreeChanged: () => {}, graphChanged: () => {}, repoChanged: () => {} },
              isFocused: () => focused,
              now: () => wall,
              statusCostMs: (id) => measured.get(id) ?? null,
              fingerprint: () => "0"
            });
            refresher.report(1, [...ids]);
            for (let tick = 1; tick <= 360; tick++) {
              wall += 5_000;
              elapsed += 5_000;
              for (const step of steps) if (step.tick === tick) wall -= step.backMs;
              await refresher.tick();
            }
            for (const [i, id] of ids.entries()) {
              const window =
                Math.max(VISIBLE_STALE_MS, (costs[i] ?? 0) * VISIBLE_STATUS_GAP_FACTOR) *
                (focused ? 1 : UNFOCUSED_STALE_FACTOR);
              const stepSlack = steps.length === 0 ? 0 : window;
              const bound = window + stepSlack + 5_000;
              const seen = [...reads.get(id)!, elapsed];
              for (let k = 1; k < seen.length; k++) {
                expect(seen[k]! - seen[k - 1]!).toBeLessThanOrEqual(bound);
              }
            }
          }
        ),
        { numRuns: 20 }
      );
    } finally {
      db.close();
    }
  });

  it("does not stall a visible row after the wall clock steps back an hour", async () => {
    const db = openDatabase(":memory:");
    seedRows(db, ["w0"]);
    try {
      let wall = 10_000_000;
      const reads: number[] = [];
      let cached = state("w0", wall);
      const refresher = new VisibleWorktreeRefresher({
        db,
        state: {
          getCached: () => cached,
          compute: () => {
            reads.push(wall);
            cached = state("w0", wall);
            return Promise.resolve(cached);
          }
        },
        emit: { worktreeChanged: () => {}, graphChanged: () => {}, repoChanged: () => {} },
        isFocused: () => true,
        now: () => wall,
        statusCostMs: () => 100,
        fingerprint: () => "0"
      });
      refresher.report(1, ["w0"]);
      wall -= 3_600_000;
      for (let i = 0; i < 24; i++) {
        wall += 5_000;
        await refresher.tick();
      }
      // Two minutes of rounds: read at once, then on the 30s clock, not every round.
      expect(reads).toHaveLength(4);
    } finally {
      db.close();
    }
  });

  // Rule: a round reads each visible row's snapshot once. The sort used to
  // re-query SQLite on every comparison, ~3 queries per row per 5s round.
  it("reads each row's cached snapshot at most once per round, plus the batch it re-reads", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `w${String(i).padStart(3, "0")}`);
    const db = openDatabase(":memory:");
    seedRows(db, ids);
    try {
      let wall = 10_000_000;
      let lookups = 0;
      const cache = new Map(ids.map((id, i) => [id, state(id, wall - i)]));
      const refresher = new VisibleWorktreeRefresher({
        db,
        state: {
          getCached: (id) => {
            lookups += 1;
            return cache.get(id) ?? null;
          },
          compute: (id) => {
            const fresh = state(id, wall);
            cache.set(id, fresh);
            return Promise.resolve(fresh);
          }
        },
        emit: { worktreeChanged: () => {}, graphChanged: () => {}, repoChanged: () => {} },
        isFocused: () => true,
        now: () => wall,
        statusCostMs: () => 100,
        fingerprint: () => "0"
      });
      refresher.report(1, ids);
      wall += VISIBLE_STALE_MS; // every row due
      await refresher.tick();
      expect(lookups).toBeLessThanOrEqual(ids.length + VISIBLE_BATCH);
    } finally {
      db.close();
    }
  });
});

describe("StatusCostBudget", () => {
  it("admits a cheap worktree every time and spaces a slow one by its cost", () => {
    let clock = 0;
    const costs = new Map<string, number>([["cheap", 50], ["slow", 16_000]]);
    const budget = new StatusCostBudget((id) => costs.get(id) ?? null, 10, () => clock);
    const admitted: string[] = [];
    for (let i = 0; i < 40; i++) {
      for (const id of ["cheap", "slow", "unknown"]) {
        if (budget.tryStart(id)) admitted.push(`${id}@${clock}`);
      }
      clock += 15_000;
    }
    expect(admitted.filter((a) => a.startsWith("cheap@"))).toHaveLength(40);
    expect(admitted.filter((a) => a.startsWith("unknown@"))).toHaveLength(40);
    // 600s of 15s polls at 160s apart: 0, 165, 330, 495.
    expect(admitted.filter((a) => a.startsWith("slow@"))).toEqual([
      "slow@0", "slow@165000", "slow@330000", "slow@495000"
    ]);
  });

  // Coming back to the window refreshes a slow worktree once its last read
  // has had time to finish, even though the poll's 10x gap has not passed.
  it("lets a per-trigger factor admit a focus refresh the poll gap would hold", () => {
    let clock = 0;
    const budget = new StatusCostBudget(() => 2_000, 10, () => clock);
    expect(budget.tryStart("w")).toBe(true);
    clock += 1_000;
    expect(budget.tryStart("w", 1)).toBe(false); // the first read is still running
    clock += 1_500;
    expect(budget.tryStart("w")).toBe(false); // poll: 20s gap not passed
    expect(budget.tryStart("w", 1)).toBe(true); // focus: admitted
  });

  // The selected worktree is usually a visible row too: a read the visible
  // refresher just took must hold the active poll back as well.
  it("admits a poll after the wall clock steps back, then paces again", () => {
    let clock = 10_000_000;
    let readAt: number | null = null;
    const budget = new StatusCostBudget(() => 2_000, 10, () => clock, () => readAt);
    expect(budget.tryStart("w")).toBe(true);
    readAt = clock; // the read finished; its stamp is now an hour ahead...
    clock -= 3_600_000; // ...because the clock stepped back
    clock += 15_000;
    expect(budget.tryStart("w")).toBe(true);
    clock += 15_000;
    expect(budget.tryStart("w")).toBe(false); // 20s gap from the admitted poll
    clock += 15_000;
    expect(budget.tryStart("w")).toBe(true);
  });

  it("counts a read another refresher took", () => {
    let clock = 100_000;
    let readAt: number | null = null;
    const budget = new StatusCostBudget(() => 16_000, 10, () => clock, () => readAt);
    expect(budget.tryStart("w")).toBe(true);
    clock += 200_000;
    readAt = clock - 15_000; // the visible refresher finished a read 15s ago
    expect(budget.tryStart("w")).toBe(false);
    clock += 150_000;
    expect(budget.tryStart("w")).toBe(true);
  });
});
