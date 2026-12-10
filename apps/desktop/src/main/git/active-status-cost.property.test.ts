import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ok } from "@pwrgit/shared";
import { openDatabase } from "../persistence/db";
import { ChangeSetWatch } from "./changes-watch";
import { CheckoutCostTracker } from "./checkout-cost";
import type { GitExec } from "./dugite";
import {
  ACTIVE_STATUS_GAP_FACTOR,
  createActiveStatusBudget
} from "./status-cost-budget";
import { WorktreeStateService } from "./worktree-state";

/**
 * Rule: every background `git status` a refresh runs is charged to its budget.
 * The selected worktree's poll runs two (the state read and the -uall
 * change-set read), so consecutive polls are spaced by both costs together,
 * and a status that runs long and then fails still counts.
 */

type Step =
  | { kind: "poll" }
  | { kind: "advance"; ms: number }
  | { kind: "costs"; stateMs: number; changeSetMs: number };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.constant({ kind: "poll" as const }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 1, max: 60_000 }) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("costs" as const),
      // A collapsed untracked tree keeps the state read cheap while the -uall
      // read walks every file under it.
      stateMs: fc.integer({ min: 1, max: 2_000 }),
      changeSetMs: fc.integer({ min: 1, max: 20_000 })
    })
  }
);

describe("active worktree status budget", () => {
  it("spaces polls by the cost of both statuses an active refresh runs", () => {
    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 120 }), (steps) => {
        let clock = 1_000_000;
        const tracker = new CheckoutCostTracker();
        const budget = createActiveStatusBudget({
          tracker,
          lastReadAt: () => null,
          now: () => clock
        });
        let next = { stateMs: 20, changeSetMs: 20 };
        let last: { at: number; stateMs: number; changeSetMs: number } | null = null;
        for (const step of steps) {
          if (step.kind === "advance") clock += step.ms;
          else if (step.kind === "costs") next = step;
          else if (budget.tryStart("w")) {
            if (last !== null) {
              expect(clock - last.at).toBeGreaterThanOrEqual(
                (last.stateMs + last.changeSetMs) * ACTIVE_STATUS_GAP_FACTOR
              );
            }
            // Both reads run and are measured, as refreshActive does.
            tracker.recordStatusDuration("w", next.stateMs);
            tracker.recordChangeSetDuration("w", next.changeSetMs);
            last = { at: clock, ...next };
          }
        }
      }),
      { numRuns: 400 }
    );
  });
});

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const exit = (exitCode: number, stdout = ""): Awaited<ReturnType<GitExec>> =>
  ok({ stdout, stderr: exitCode === 0 ? "" : "fatal: Unable to create index.lock", exitCode });

describe("failed reads and the recorded cost", () => {
  // A status that dies in 1ms (spawn refused, an early fatal:) must not erase
  // the 16s a real read takes, or the budget drops back to every 30s.
  it("never lets a failed read lower the cost a successful one measured", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            ms: fc.oneof(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 1_000, max: 30_000 })),
            failed: fc.boolean(),
            changeSet: fc.boolean()
          }),
          { minLength: 1, maxLength: 40 }
        ),
        (reads) => {
          const tracker = new CheckoutCostTracker();
          let state: number | undefined;
          let changeSet: number | undefined;
          for (const read of reads) {
            if (read.changeSet) {
              tracker.recordChangeSetDuration("w", read.ms, read.failed);
              changeSet = read.failed ? Math.max(changeSet ?? read.ms, read.ms) : read.ms;
            } else {
              tracker.recordStatusDuration("w", read.ms, read.failed);
              state = read.failed ? Math.max(state ?? read.ms, read.ms) : read.ms;
            }
            expect(tracker.getLastStatusDurationMs("w")).toBe(state ?? null);
            expect(tracker.getActiveRefreshCostMs("w")).toBe(
              state === undefined && changeSet === undefined ? null : (state ?? 0) + (changeSet ?? 0)
            );
          }
        }
      ),
      { numRuns: 400 }
    );
  });
});

describe("status cost measurement", () => {
  it("records a worktree status that ran long and then failed", async () => {
    const db = openDatabase(":memory:");
    try {
      db.prepare("INSERT INTO profiles(id, name, email) VALUES ('p1', 'Test', 't@e.org')").run();
      db.prepare("INSERT INTO repos(id, profile_id, name, path) VALUES ('r1', 'p1', 'repo', ?)").run(process.cwd());
      db.prepare(
        "INSERT INTO worktrees(id, repo_id, branch, path, is_primary) VALUES ('w1', 'r1', 'main', ?, 1)"
      ).run(process.cwd());
      const fakeGit: GitExec = async (args) => {
        if (args.includes("status")) {
          await delay(40);
          return exit(128);
        }
        return exit(0);
      };
      const state = new WorktreeStateService(db, fakeGit);
      const recorded = new Map<string, number>();
      state.onStatusDuration((id, ms) => recorded.set(id, ms));
      await state.compute("w1");
      expect(recorded.get("w1")).toBeGreaterThanOrEqual(30);
    } finally {
      db.close();
    }
  });

  it("records the -uall change-set status, failed or not", async () => {
    const recorded: number[] = [];
    let code = 0;
    const fakeGit: GitExec = async () => {
      await delay(40);
      return exit(code, "1 .M N... 100644 100644 100644 a b f.txt\n");
    };
    const watch = new ChangeSetWatch(fakeGit, (_id, ms) => recorded.push(ms));
    await watch.hasChanged("w1", "/tmp");
    code = 128;
    await watch.hasChanged("w1", "/tmp");
    expect(recorded).toHaveLength(2);
    for (const ms of recorded) expect(ms).toBeGreaterThanOrEqual(30);
  });

  it("charges an active refresh for both reads", () => {
    const tracker = new CheckoutCostTracker();
    expect(tracker.getActiveRefreshCostMs("w")).toBeNull();
    tracker.recordStatusDuration("w", 300);
    expect(tracker.getActiveRefreshCostMs("w")).toBe(300);
    tracker.recordChangeSetDuration("w", 8_000);
    expect(tracker.getActiveRefreshCostMs("w")).toBe(8_300);
    tracker.clear("w");
    expect(tracker.getActiveRefreshCostMs("w")).toBeNull();
  });
});
