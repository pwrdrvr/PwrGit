import fc from "fast-check";
import { ok } from "@pwrgit/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RemoteTipChecker,
  REMOTE_AMBIENT_BUCKET_CAPACITY,
  REMOTE_AMBIENT_BUCKET_REFILL_MS,
  REMOTE_AMBIENT_REPO_CAP,
  REMOTE_CHECK_BACKOFF_STEPS_MS,
  REMOTE_SELECTED_FRESH_MS,
  REMOTE_VISIBLE_DEBOUNCE_MS,
  type RemoteCheckReason,
  type RemoteCheckRequest
} from "./remote-tip-checker";

const MINUTE = 60_000;

type RecordedCall = {
  at: number;
  ids: string[];
  repo: string;
  reason: RemoteCheckReason;
};

describe("RemoteTipChecker ambient budget, MRU cap, and adaptive backoff invariants", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("property: untouched visible repositories are never ambiently checked under any visibility/focus/tick schedule", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("report" as const),
              win: fc.integer({ min: 1, max: 3 }),
              repos: fc.uniqueArray(fc.integer({ min: 0, max: 14 }), { minLength: 0, maxLength: 10 })
            }),
            fc.record({ kind: fc.constant("focus" as const) }),
            fc.record({ kind: fc.constant("tick" as const) }),
            fc.record({
              kind: fc.constant("advance" as const),
              ms: fc.integer({ min: 500, max: 30 * MINUTE })
            })
          ),
          { minLength: 4, maxLength: 25 }
        ),
        async (steps) => {
          vi.setSystemTime(new Date("2026-12-15T00:00:00.000Z"));
          const calls: RecordedCall[] = [];
          const checker = new RemoteTipChecker({
            isFocused: () => true,
            repositoryFor: (id) => `repo-${id}`,
            check: async (ids, request: RemoteCheckRequest) => {
              calls.push({ at: Date.now(), ids: [...ids], repo: `repo-${ids[0]}`, reason: request.reason });
              return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
            }
          });
          try {
            for (const step of steps) {
              if (step.kind === "report") {
                checker.report(step.win, step.repos.map((r) => `r${r}`));
              } else if (step.kind === "focus") {
                checker.focus();
              } else if (step.kind === "tick") {
                checker.tick();
              } else {
                await vi.advanceTimersByTimeAsync(step.ms);
              }
            }
            await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
            expect(calls).toEqual([]);
          } finally {
            checker.stop();
          }
        }
      ),
      { numRuns: 35 }
    );
  });

  it("property: ambient checks never touch repositories outside the 5 most recently interacted repos", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 11 }), { minLength: 6, maxLength: 20 }),
        fc.array(
          fc.oneof(
            fc.record({ kind: fc.constant("tick" as const) }),
            fc.record({ kind: fc.constant("focus" as const) }),
            fc.record({
              kind: fc.constant("advance" as const),
              ms: fc.integer({ min: 2 * MINUTE, max: 15 * MINUTE })
            })
          ),
          { minLength: 4, maxLength: 16 }
        ),
        async (interactions, ambientSteps) => {
          vi.setSystemTime(new Date("2026-12-15T00:00:00.000Z"));
          const ambientCalls: RecordedCall[] = [];
          const checker = new RemoteTipChecker({
            isFocused: () => true,
            repositoryFor: (id) => `repo-${id}`,
            check: async (ids, request) => {
              if (request.reason !== "selected" && request.reason !== "hover") {
                ambientCalls.push({ at: Date.now(), ids: [...ids], repo: `repo-${ids[0]}`, reason: request.reason });
              }
              return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
            }
          });
          try {
            const mru: string[] = [];
            const allVisible = Array.from({ length: 12 }, (_, i) => `r${i}`);
            checker.report(1, allVisible);
            await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);

            for (const idx of interactions) {
              const id = `r${idx}`;
              const repo = `repo-${id}`;
              await vi.advanceTimersByTimeAsync(50);
              await checker.request(id, "selected").result;
              const existing = mru.indexOf(repo);
              if (existing !== -1) mru.splice(existing, 1);
              mru.unshift(repo);
            }
            const allowedTop5 = new Set(mru.slice(0, REMOTE_AMBIENT_REPO_CAP));
            ambientCalls.length = 0;

            for (const step of ambientSteps) {
              if (step.kind === "tick") checker.tick();
              else if (step.kind === "focus") checker.focus();
              else await vi.advanceTimersByTimeAsync(step.ms);
              await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
            }

            for (const call of ambientCalls) {
              expect(allowedTop5.has(call.repo)).toBe(true);
            }
          } finally {
            checker.stop();
          }
        }
      ),
      { numRuns: 25 }
    );
  });

  it("property: unchanged automatic checks back off (2m -> 5m -> 15m -> 30m) and then pause indefinitely", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.integer({ min: 15_000, max: 10 * MINUTE }),
          { minLength: 20, maxLength: 50 }
        ),
        fc.constantFrom("visible-tick", "header-periodic") as fc.Arbitrary<"visible-tick" | "header-periodic">,
        async (stepDeltas, driver) => {
          vi.setSystemTime(new Date("2026-12-15T00:00:00.000Z"));
          const callTimes: number[] = [];
          const checker = new RemoteTipChecker({
            isFocused: () => true,
            repositoryFor: () => "repo-a",
            check: async (ids) => {
              callTimes.push(Date.now());
              return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
            }
          });
          try {
            checker.report(1, ["wt-a"]);
            await checker.request("wt-a", "selected").result;
            expect(callTimes).toHaveLength(1);

            for (const delta of stepDeltas) {
              await vi.advanceTimersByTimeAsync(delta);
              if (driver === "visible-tick") {
                checker.tick();
                await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
              } else {
                const pending = checker.request("wt-a", "periodic");
                await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
                const reply = await pending.result;
                // Backing off / pausing must never degrade a settled header into "unavailable".
                expect(reply.ok && reply.value.status !== "unavailable").toBe(true);
              }
            }

            const automaticTimes = callTimes.slice(1);
            expect(automaticTimes.length).toBeLessThanOrEqual(REMOTE_CHECK_BACKOFF_STEPS_MS.length);
            for (let i = 0; i < automaticTimes.length; i += 1) {
              const gap = automaticTimes[i]! - callTimes[i]!;
              expect(gap).toBeGreaterThanOrEqual(REMOTE_CHECK_BACKOFF_STEPS_MS[i]!);
            }

            // Once paused, hours of focus/tick/periodic activity produce zero extra checks.
            await vi.advanceTimersByTimeAsync(4 * 60 * MINUTE);
            const beforeSilentWindow = callTimes.length;
            for (let i = 0; i < 6; i += 1) {
              await vi.advanceTimersByTimeAsync(30 * MINUTE);
              checker.focus();
              checker.tick();
              const pending = checker.request("wt-a", "periodic");
              await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
              await pending.result;
            }
            if (beforeSilentWindow >= 1 + REMOTE_CHECK_BACKOFF_STEPS_MS.length) {
              expect(callTimes.length).toBe(beforeSilentWindow);
            } else {
              expect(callTimes.length).toBeLessThanOrEqual(1 + REMOTE_CHECK_BACKOFF_STEPS_MS.length);
            }
          } finally {
            checker.stop();
          }
        }
      ),
      { numRuns: 20 }
    );
  });

  it("property: ambient checks strictly obey the global token bucket burst cap and refill ceiling", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({ kind: fc.constant("focus" as const) }),
            fc.record({ kind: fc.constant("tick" as const) }),
            fc.record({
              kind: fc.constant("advance" as const),
              ms: fc.integer({ min: 1_000, max: 6 * MINUTE })
            })
          ),
          { minLength: 5, maxLength: 30 }
        ),
        async (steps) => {
          vi.setSystemTime(new Date("2026-12-15T00:00:00.000Z"));
          const ambientTimes: number[] = [];
          const checker = new RemoteTipChecker({
            isFocused: () => true,
            repositoryFor: (id) => `repo-${id}`,
            check: async (ids, request) => {
              if (request.reason !== "selected" && request.reason !== "hover") {
                ambientTimes.push(Date.now());
              }
              return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
            }
          });
          try {
            const repos = ["r0", "r1", "r2", "r3", "r4"];
            checker.report(1, repos);
            for (const id of repos) {
              await checker.request(id, "selected").result;
            }
            // Refill token bucket fully before measuring the observation window.
            await vi.advanceTimersByTimeAsync(
              REMOTE_AMBIENT_BUCKET_CAPACITY * REMOTE_AMBIENT_BUCKET_REFILL_MS + 10 * MINUTE
            );
            ambientTimes.length = 0;
            const windowStart = Date.now();

            for (const step of steps) {
              if (step.kind === "focus") checker.focus();
              else if (step.kind === "tick") checker.tick();
              else await vi.advanceTimersByTimeAsync(step.ms);
              await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
            }

            const elapsed = Date.now() - windowStart;
            const maxAllowed =
              REMOTE_AMBIENT_BUCKET_CAPACITY + Math.floor(elapsed / REMOTE_AMBIENT_BUCKET_REFILL_MS);
            expect(ambientTimes.length).toBeLessThanOrEqual(maxAllowed);

            for (let i = 0; i < ambientTimes.length; i += 1) {
              let inBurst = 0;
              for (
                let j = i;
                j < ambientTimes.length && ambientTimes[j]! - ambientTimes[i]! < REMOTE_AMBIENT_BUCKET_REFILL_MS;
                j += 1
              ) {
                inBurst += 1;
              }
              expect(inBurst).toBeLessThanOrEqual(REMOTE_AMBIENT_BUCKET_CAPACITY);
            }
          } finally {
            checker.stop();
          }
        }
      ),
      { numRuns: 25 }
    );
  });

  it("resets backoff to 2m when a check observes remote movement and stays paused otherwise", async () => {
    let remoteMoved = false;
    let calls = 0;
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      repositoryFor: () => "repo-a",
      check: async (ids) => {
        calls += 1;
        return new Map(
          ids.map((id) => [id, { answer: ok({ status: "checked" as const }), changed: remoteMoved }])
        );
      }
    });
    try {
      checker.report(1, ["wt-a"]);
      await checker.request("wt-a", "selected").result;
      expect(calls).toBe(1);

      // Step 0 -> 2m unchanged -> streak 1 (next 5m).
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      checker.tick();
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(calls).toBe(2);

      // At +2m (only 2m after last check, needs 5m), no check runs.
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      checker.tick();
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(calls).toBe(2);

      // At +5m total, remote moves -> streak resets to 0 (next 2m!).
      remoteMoved = true;
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      checker.tick();
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(calls).toBe(3);

      remoteMoved = false;
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      checker.tick();
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(calls).toBe(4);
    } finally {
      checker.stop();
    }
  });

  it("skips redundant selected checks within the freshness window after recent check or sync", async () => {
    let calls = 0;
    let branch = "main";
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      keyFor: (id) => `${id}\0${branch}`,
      repositoryFor: () => "repo-a",
      check: async (ids) => {
        calls += 1;
        return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
      }
    });
    try {
      expect(await checker.request("wt-a", "selected").result).toEqual(ok({ status: "checked" }));
      expect(calls).toBe(1);

      // Re-selecting within 60s reuses the fresh result without opening SSH.
      await vi.advanceTimersByTimeAsync(REMOTE_SELECTED_FRESH_MS - 1_000);
      expect(await checker.request("wt-a", "selected").result).toEqual(ok({ status: "checked" }));
      expect(calls).toBe(1);

      // Switching to a different branch still checks that branch.
      branch = "feature";
      expect(await checker.request("wt-a", "selected").result).toEqual(ok({ status: "checked" }));
      expect(calls).toBe(2);

      // Targeted bulk sync covers only its synced worktree keys, not a newly switched branch.
      checker.noteRepositoryChecked("repo-a", {
        full: false,
        changed: false,
        userAction: false,
        worktreeKeys: ["wt-a\0feature"]
      });
      expect(await checker.request("wt-a", "selected").result).toEqual(ok({ status: "checked" }));
      expect(calls).toBe(2);

      branch = "other";
      expect(await checker.request("wt-a", "selected").result).toEqual(ok({ status: "checked" }));
      expect(calls).toBe(3);

      // Full sync covers any branch for REMOTE_SELECTED_FRESH_MS.
      checker.noteRepositoryChecked("repo-a", { full: true, userAction: true });
      branch = "third";
      expect(await checker.request("wt-a", "selected").result).toEqual(ok({ status: "checked" }));
      expect(calls).toBe(3);

      // Once freshness expires, selected checks again.
      await vi.advanceTimersByTimeAsync(REMOTE_SELECTED_FRESH_MS);
      expect(await checker.request("wt-a", "selected").result).toEqual(ok({ status: "checked" }));
      expect(calls).toBe(4);
    } finally {
      checker.stop();
    }
  });

  it("never triggers SSH on hover and never promotes untouched repos via automatic bulk sync", async () => {
    let calls = 0;
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      repositoryFor: (id) => `repo-${id}`,
      check: async (ids) => {
        calls += 1;
        return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
      }
    });
    try {
      checker.report(1, ["a", "b"]);
      expect(await checker.request("a", "hover").result).toEqual(ok({ status: "superseded" }));
      expect(calls).toBe(0);

      // Automatic bulk sync on untouched repo "b" must NOT promote it into MRU.
      checker.noteRepositoryChecked("repo-b", { full: false, changed: true, userAction: false });
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      checker.focus();
      checker.tick();
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(calls).toBe(0);
    } finally {
      checker.stop();
    }
  });

  it("yields to in-flight external syncs without burning tokens and shares state across canonical aliases", async () => {
    let externalActive = true;
    const checkedRepos: string[] = [];
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      repositoryFor: (id) => {
        if (id === "wt-profile-a") return "repo-profile-a";
        if (id === "wt-profile-b") return "repo-profile-b";
        return `repo-${id}`;
      },
      resolveRepository: (repo) =>
        repo === "repo-profile-a" || repo === "repo-profile-b" ? "/canonical/.git" : repo,
      isExternalSyncActive: (canonical) => canonical === "/canonical/.git" && externalActive,
      check: async (ids) => {
        checkedRepos.push(...ids);
        return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
      }
    });
    try {
      checker.report(1, ["wt-profile-a", "other-1", "other-2", "other-3"]);
      checker.report(2, ["wt-profile-b"]);
      checker.noteUserInteraction("repo-other-1");
      checker.noteUserInteraction("repo-other-2");
      checker.noteUserInteraction("repo-other-3");
      checker.noteUserInteraction("repo-profile-a");

      // While external sync is active on canonical repo, it yields WITHOUT burning
      // any of the 3 ambient tokens — all 3 other interacted repos run in this burst.
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      checker.tick();
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(checkedRepos).toEqual(["other-3", "other-2", "other-1"]);

      // Once external sync completes via noteRepositoryChecked on sibling repoId,
      // both canonical aliases share freshness and do not immediately re-probe.
      externalActive = false;
      checkedRepos.length = 0;
      checker.noteRepositoryChecked("repo-profile-b", { full: true, changed: false, userAction: false });
      expect(await checker.request("wt-profile-a", "selected").result).toEqual(ok({ status: "checked" }));
      expect(checkedRepos).toEqual([]);
    } finally {
      checker.stop();
    }
  });

  it("noteSyncStarted cancels unstarted ambient checks without promoting MRU or resetting backoff", async () => {
    const calls: string[] = [];
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      repositoryFor: (id) => (id === "wt-a" ? "repo-a" : "repo-untouched"),
      resolveRepository: (repo) => (repo === "repo-a" || repo === "repo-a-alias" ? "/canonical-a/.git" : repo),
      check: async (ids) => {
        calls.push(...ids);
        return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
      }
    });
    try {
      // Untouched repo: noteSyncStarted must NOT promote it into MRU.
      checker.report(1, ["wt-untouched"]);
      checker.noteSyncStarted("repo-untouched");
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      checker.tick();
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(calls).toEqual([]);

      // Interacted repo: exhaust step 0 -> step 1 (5m backoff), then queue an ambient check
      // at +5m and cancel it via noteSyncStarted on a canonical alias before debounce fires.
      checker.noteUserInteraction("repo-a");
      checker.report(1, ["wt-a"]);
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(calls).toEqual(["wt-a"]); // streak 0 -> 1 (5m)

      await vi.advanceTimersByTimeAsync(REMOTE_CHECK_BACKOFF_STEPS_MS[1]);
      const pending = checker.request("wt-a", "periodic");
      checker.noteSyncStarted("repo-a-alias");
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(await pending.result).toEqual(ok({ status: "superseded" }));
      expect(calls).toEqual(["wt-a"]);

      // Completing a non-changing sync keeps backoff advancing (step 1 -> 2, 15m),
      // proving noteSyncStarted did not reset unchangedStreak.
      checker.noteRepositoryChecked("repo-a-alias", { full: false, changed: false, userAction: false });
      await vi.advanceTimersByTimeAsync(REMOTE_CHECK_BACKOFF_STEPS_MS[0]);
      checker.tick();
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(calls).toEqual(["wt-a"]);
    } finally {
      checker.stop();
    }
  });

  it("frees MRU slots on lockForRemoval and never records MRU for locked, stopped, or missing repos", async () => {
    const calls: string[] = [];
    const missing = new Set<string>(["wt-missing"]);
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      repositoryFor: (id) => (missing.has(id) ? null : `repo-${id}`),
      check: async (ids) => {
        calls.push(...ids);
        return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
      }
    });
    try {
      // Interact with 6 repos: r0 is pushed out of top-5 by r1..r5.
      for (let i = 0; i <= REMOTE_AMBIENT_REPO_CAP; i += 1) {
        checker.noteUserInteraction(`repo-r${i}`);
        await vi.advanceTimersByTimeAsync(10);
      }
      // Missing worktree selection must NOT burn an MRU slot.
      expect(await checker.request("wt-missing", "selected").result).toEqual(ok({ status: "superseded" }));

      // Removing r5 frees a top-5 slot so r0 becomes ambient-eligible again.
      const release = await checker.lockForRemoval("repo-r5");
      // Selecting or noting interaction on a locked repo must NOT re-populate MRU.
      expect(await checker.request("r5", "selected").result).toEqual(ok({ status: "superseded" }));
      checker.noteUserInteraction("repo-r5");
      release();

      // Report only r0 and r5: r0 MUST run (now in top-5), r5 MUST NOT (removed from MRU).
      checker.report(1, ["r0", "r5"]);
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(calls).toEqual(["r0"]);

      // Post-stop selected requests must NOT populate MRU or run.
      checker.stop();
      expect(await checker.request("r5", "selected").result).toEqual(ok({ status: "superseded" }));
      expect(calls).toEqual(["r0"]);
    } finally {
      checker.stop();
    }
  });

  it("coalesced sibling noteRepositoryChecked preserves backoff, lastCheckedAt, and cached answers", async () => {
    const calls: string[] = [];
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      keyFor: (id) => `${id}\0main`,
      repositoryFor: (id) => (id === "wt-a" ? "repo-a" : "repo-b"),
      resolveRepository: () => "/shared/.git",
      check: async (ids) => {
        calls.push(...ids);
        return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
      }
    });
    try {
      checker.noteUserInteraction("repo-a");
      checker.report(1, ["wt-a", "wt-b"]);

      // Leader sync at T=0 with changed: false -> streak 0 -> 1 (5m backoff).
      checker.noteRepositoryChecked("repo-a", {
        full: false,
        changed: false,
        userAction: false,
        worktreeKeys: ["wt-a\0main"]
      });

      // 20s later, coalesced sibling registers wt-b without advancing streak (stays 1, not 2)
      // and anchors wt-b freshness to T=0 (expires at T=60s, not T=80s).
      await vi.advanceTimersByTimeAsync(20_000);
      checker.noteRepositoryChecked("repo-b", {
        full: false,
        changed: false,
        userAction: false,
        coalesced: true,
        worktreeKeys: ["wt-b\0main"]
      });

      // Within 60s of leader (T=20s), selecting wt-b skips SSH.
      expect(await checker.request("wt-b", "selected").result).toEqual(ok({ status: "checked" }));
      expect(calls).toEqual([]);

      // Re-record leader with changed: false -> streak 1 (5m), then sibling coalesced at +20s.
      // (Note: direct select above reset streak to 0 via noteUserInteraction; test pure backoff now.)
      checker.noteRepositoryChecked("repo-a", {
        full: false,
        changed: false,
        userAction: false,
        worktreeKeys: ["wt-a\0main"]
      });
      await vi.advanceTimersByTimeAsync(20_000);
      checker.noteRepositoryChecked("repo-b", {
        full: false,
        changed: false,
        userAction: false,
        coalesced: true,
        worktreeKeys: ["wt-b\0main"]
      });

      // Wait remaining time until 5m after leader (5m - 20s): ambient check MUST run at 5m,
      // proving coalesced sibling neither double-advanced streak to 15m nor shifted lastCheckedAt by +20s.
      await vi.advanceTimersByTimeAsync(REMOTE_CHECK_BACKOFF_STEPS_MS[1] - 20_000);
      checker.tick();
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(calls).toEqual(["wt-a", "wt-b"]);

      // Coalesced sibling also must NOT clear fresh cached answers for wt-a.
      checker.noteRepositoryChecked("repo-b", {
        full: false,
        changed: false,
        userAction: false,
        coalesced: true,
        worktreeKeys: ["wt-b\0main"]
      });
      expect(await checker.request("wt-a", "selected").result).toEqual(ok({ status: "checked" }));
      expect(calls).toEqual(["wt-a", "wt-b"]);
    } finally {
      checker.stop();
    }
  });

  it("reconcile() does not charge remainingBudget for already-running repos and starve sibling repos", async () => {
    let releaseRunning!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRunning = resolve; });
    const started: string[] = [];
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      repositoryFor: (id) => `repo-${id}`,
      check: async (ids) => {
        started.push(...ids);
        if (ids.includes("r-running-1") || ids.includes("r-running-2")) {
          await gate;
        }
        return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
      }
    });
    try {
      // Interact with 3 repos so r-running-1 and r-running-2 outrank r-sibling in MRU.
      checker.noteUserInteraction("repo-r-sibling");
      await vi.advanceTimersByTimeAsync(10);
      checker.noteUserInteraction("repo-r-running-1");
      await vi.advanceTimersByTimeAsync(10);
      checker.noteUserInteraction("repo-r-running-2");

      // Start r-running-1 and r-running-2 (consumes 2 of 3 ambient tokens, leaving 1 token).
      checker.report(1, ["r-running-1", "r-running-2"]);
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(started).toEqual(["r-running-2", "r-running-1"]);

      // While both higher-MRU repos are still in flight, report r-sibling visible too.
      // reconcile() must NOT charge the 1 remaining token to the already-running repos.
      checker.report(1, ["r-running-1", "r-running-2", "r-sibling"]);
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(started).toEqual(["r-running-2", "r-running-1", "r-sibling"]);

      releaseRunning();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      releaseRunning?.();
      checker.stop();
    }
  });
});
