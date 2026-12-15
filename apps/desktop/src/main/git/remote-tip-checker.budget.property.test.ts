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
  type RemoteCheckAnswer,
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

  it("property: stateful model preserves MRU cap, untouched silence, serialization, external-sync yield, and token ceiling", async () => {
    const REPOS = ["r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"] as const;
    const canonicalOf = (repo: string): string =>
      repo === "r0" || repo === "r1" ? "canon-shared" : repo;

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({ kind: fc.constant("interact" as const), repoIdx: fc.integer({ min: 0, max: 7 }) }),
            fc.record({ kind: fc.constant("select" as const), repoIdx: fc.integer({ min: 0, max: 7 }), wt: fc.integer({ min: 0, max: 1 }) }),
            fc.record({ kind: fc.constant("hover" as const), repoIdx: fc.integer({ min: 0, max: 7 }), wt: fc.integer({ min: 0, max: 1 }) }),
            fc.record({ kind: fc.constant("periodic" as const), repoIdx: fc.integer({ min: 0, max: 7 }), wt: fc.integer({ min: 0, max: 1 }) }),
            fc.record({
              kind: fc.constant("report" as const),
              win: fc.integer({ min: 1, max: 2 }),
              items: fc.uniqueArray(fc.integer({ min: 0, max: 15 }), { minLength: 0, maxLength: 8 })
            }),
            fc.record({ kind: fc.constant("focus" as const) }),
            fc.record({ kind: fc.constant("setFocused" as const), focused: fc.boolean() }),
            fc.record({ kind: fc.constant("tick" as const) }),
            fc.record({
              kind: fc.constant("advance" as const),
              ms: fc.constantFrom(50, 200, 500, 30_000, 60_000, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE)
            }),
            fc.record({
              kind: fc.constant("switchBranch" as const),
              repoIdx: fc.integer({ min: 0, max: 7 }),
              wt: fc.integer({ min: 0, max: 1 }),
              branch: fc.constantFrom("main", "feat", "dev")
            }),
            fc.record({ kind: fc.constant("invalidate" as const), repoIdx: fc.integer({ min: 0, max: 7 }) }),
            fc.record({ kind: fc.constant("syncStart" as const), repoIdx: fc.integer({ min: 0, max: 7 }) }),
            fc.record({
              kind: fc.constant("repoChecked" as const),
              repoIdx: fc.integer({ min: 0, max: 7 }),
              full: fc.boolean(),
              changed: fc.boolean(),
              userAction: fc.boolean(),
              coalesced: fc.boolean()
            }),
            fc.record({ kind: fc.constant("toggleExternal" as const), repoIdx: fc.integer({ min: 0, max: 7 }), active: fc.boolean() }),
            fc.record({ kind: fc.constant("remove" as const), repoIdx: fc.integer({ min: 0, max: 7 }) })
          ),
          { minLength: 8, maxLength: 35 }
        ),
        async (ops) => {
          vi.setSystemTime(new Date("2026-12-15T00:00:00.000Z"));
          let focused = true;
          const branches = new Map<string, string>();
          const externalSync = new Set<string>();
          const inFlightByCanon = new Map<string, number>();

          const interactedAt = new Map<string, { at: number; seq: number }>();
          let oracleSeq = 0;
          const recordOracleInteraction = (canon: string): void => {
            interactedAt.set(canon, { at: Date.now(), seq: ++oracleSeq });
          };
          const oracleTop5 = (): Set<string> => {
            const entries = [...interactedAt.entries()].sort((a, b) =>
              b[1].at !== a[1].at ? b[1].at - a[1].at : b[1].seq - a[1].seq
            );
            return new Set(entries.slice(0, REMOTE_AMBIENT_REPO_CAP).map(([c]) => c));
          };

          const wtIdOf = (repoIdx: number, wt: number): string => `r${repoIdx}-wt${wt}`;
          const repoOfWt = (id: string): string => id.split("-")[0]!;
          const branchOf = (id: string): string => branches.get(id) ?? "main";
          const ambientCheckTimes: number[] = [];
          const pendingPromises: Promise<unknown>[] = [];

          const checker = new RemoteTipChecker({
            isFocused: () => focused,
            keyFor: (id) => `${id}\0${branchOf(id)}`,
            repositoryFor: (id) => repoOfWt(id),
            resolveRepository: canonicalOf,
            isExternalSyncActive: (canon) => externalSync.has(canon),
            check: async (ids, request) => {
              const canon = canonicalOf(repoOfWt(ids[0]!));
              expect(inFlightByCanon.get(canon) ?? 0).toBe(0);
              inFlightByCanon.set(canon, 1);
              expect(request.reason).not.toBe("hover");

              if (request.reason !== "selected") {
                expect(focused).toBe(true);
                expect(externalSync.has(canon)).toBe(false);
                expect(interactedAt.has(canon)).toBe(true);
                expect(oracleTop5().has(canon)).toBe(true);
                ambientCheckTimes.push(Date.now());
              }
              await Promise.resolve();
              inFlightByCanon.set(canon, 0);
              return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
            }
          });

          const startTime = Date.now();
          try {
            for (const op of ops) {
              switch (op.kind) {
                case "interact": {
                  const repo = REPOS[op.repoIdx]!;
                  checker.noteUserInteraction(repo);
                  recordOracleInteraction(canonicalOf(repo));
                  break;
                }
                case "select": {
                  const id = wtIdOf(op.repoIdx, op.wt);
                  recordOracleInteraction(canonicalOf(REPOS[op.repoIdx]!));
                  pendingPromises.push(checker.request(id, "selected").result);
                  break;
                }
                case "hover": {
                  const id = wtIdOf(op.repoIdx, op.wt);
                  const before = ambientCheckTimes.length;
                  const res = await checker.request(id, "hover").result;
                  expect(res.ok).toBe(true);
                  expect(ambientCheckTimes.length).toBe(before);
                  break;
                }
                case "periodic":
                  pendingPromises.push(checker.request(wtIdOf(op.repoIdx, op.wt), "periodic").result);
                  break;
                case "report":
                  checker.report(op.win, op.items.map((n) => wtIdOf(Math.floor(n / 2), n % 2)));
                  break;
                case "focus":
                  checker.focus();
                  break;
                case "setFocused":
                  focused = op.focused;
                  break;
                case "tick":
                  checker.tick();
                  break;
                case "advance":
                  await vi.advanceTimersByTimeAsync(op.ms);
                  break;
                case "switchBranch":
                  branches.set(wtIdOf(op.repoIdx, op.wt), op.branch);
                  break;
                case "invalidate":
                  checker.invalidateRepository(REPOS[op.repoIdx]!);
                  break;
                case "syncStart":
                  checker.noteSyncStarted(REPOS[op.repoIdx]!);
                  break;
                case "repoChecked": {
                  const repo = REPOS[op.repoIdx]!;
                  if (op.userAction && !op.coalesced) recordOracleInteraction(canonicalOf(repo));
                  checker.noteRepositoryChecked(repo, {
                    full: op.full,
                    changed: op.changed,
                    userAction: op.userAction,
                    coalesced: op.coalesced,
                    worktreeKeys: [`${wtIdOf(op.repoIdx, 0)}\0${branchOf(wtIdOf(op.repoIdx, 0))}`]
                  });
                  break;
                }
                case "toggleExternal": {
                  const canon = canonicalOf(REPOS[op.repoIdx]!);
                  if (op.active) externalSync.add(canon);
                  else externalSync.delete(canon);
                  break;
                }
                case "remove": {
                  const repo = REPOS[op.repoIdx]!;
                  const release = await checker.lockForRemoval(repo);
                  interactedAt.delete(canonicalOf(repo));
                  release();
                  break;
                }
              }
            }
            await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
            await Promise.all(pendingPromises);

            const elapsed = Date.now() - startTime;
            const maxAllowed =
              REMOTE_AMBIENT_BUCKET_CAPACITY +
              Math.floor(elapsed / REMOTE_AMBIENT_BUCKET_REFILL_MS);
            expect(ambientCheckTimes.length).toBeLessThanOrEqual(maxAllowed);
          } finally {
            checker.stop();
          }
        }
      ),
      { numRuns: 35 }
    );
  });

  it("property: async interleavings settle every handle without overlapping per-repo checks", async () => {
    vi.useRealTimers();
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.constantFrom("select", "visible", "periodic", "invalidate", "syncStart", "remove"),
          { minLength: 4, maxLength: 12 }
        ),
        async (s, actions) => {
          let activeChecks = 0;
          const checker = new RemoteTipChecker({
            isFocused: () => true,
            now: () => 1_000_000,
            repositoryFor: () => "repo-a",
            check: async (ids) => {
              expect(activeChecks).toBe(0);
              activeChecks += 1;
              try {
                await s.schedule(Promise.resolve(), `check(${ids.join(",")})`);
                return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
              } finally {
                activeChecks -= 1;
              }
            }
          });
          checker.noteUserInteraction("repo-a");
          const handles: Promise<unknown>[] = [];
          try {
            for (let i = 0; i < actions.length; i += 1) {
              const act = actions[i]!;
              if (act === "select") handles.push(checker.request(`wt-${i % 2}`, "selected").result);
              else if (act === "visible") handles.push(checker.request(`wt-${i % 2}`, "visible").result);
              else if (act === "periodic") handles.push(checker.request(`wt-${i % 2}`, "periodic").result);
              else if (act === "invalidate") checker.invalidateRepository("repo-a");
              else if (act === "syncStart") checker.noteSyncStarted("repo-a");
              else handles.push(checker.lockForRemoval("repo-a").then((release) => release()));
            }
            await s.waitAll();
            checker.stop();
            await Promise.all(handles);
            expect(activeChecks).toBe(0);
          } finally {
            checker.stop();
          }
        }
      ),
      { numRuns: 25 }
    );
  });

  it("CPU-paused repositories refund ambient tokens and do not starve healthy sibling repositories", async () => {
    const calls: Array<{ repo: string; paused: boolean }> = [];
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      repositoryFor: (id) => `repo-${id}`,
      check: async (ids, request) => {
        const repo = `repo-${ids[0]}`;
        const paused = repo === "repo-paused" && request.reason !== "selected";
        calls.push({ repo, paused });
        return new Map<string, RemoteCheckAnswer>(
          ids.map((id) => [id, paused ? "paused" : ok({ status: "checked" as const })])
        );
      }
    });
    try {
      checker.noteUserInteraction("repo-h1");
      await vi.advanceTimersByTimeAsync(10);
      checker.noteUserInteraction("repo-h2");
      await vi.advanceTimersByTimeAsync(10);
      checker.noteUserInteraction("repo-h3");
      await vi.advanceTimersByTimeAsync(10);
      checker.noteUserInteraction("repo-paused");

      // Repeated ambient attempts on the paused repo must not drain the 3-token bucket.
      checker.report(1, ["paused"]);
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      checker.focus();
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      checker.tick();
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);

      checker.report(1, ["paused", "h1", "h2", "h3"]);
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(calls.filter((c) => !c.paused).map((c) => c.repo)).toEqual([
        "repo-h3",
        "repo-h2",
        "repo-h1"
      ]);
    } finally {
      checker.stop();
    }
  });

  it("canceling an unstarted ambient batch clears its timer/reason and visible joining periodic preserves userAction", async () => {
    const calls: Array<{ at: number; ids: string[]; reason: RemoteCheckReason; userAction: boolean }> = [];
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      repositoryFor: (id) => (id.startsWith("b-") ? "repo-b" : "repo-a"),
      check: async (ids, request) => {
        calls.push({ at: Date.now(), ids: [...ids], reason: request.reason, userAction: request.userAction });
        return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
      }
    });
    try {
      checker.noteUserInteraction("repo-a");
      checker.noteUserInteraction("repo-b");
      const t0 = Date.now();

      // Queue periodic at T=0, cancel at T=400ms, then report visible at T=400ms.
      const periodic = checker.request("a-1", "periodic");
      await vi.advanceTimersByTimeAsync(400);
      periodic.cancel();
      expect(await periodic.result).toEqual(ok({ status: "superseded" }));

      checker.report(1, ["a-1"]);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toHaveLength(0); // Must wait full 500ms debounce, not stale timer at T=500ms.
      await vi.advanceTimersByTimeAsync(400);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ at: t0 + 900, ids: ["a-1"], reason: "visible", userAction: true });

      // Live visible check joining an unstarted periodic batch upgrades userAction to true.
      const periodicB = checker.request("b-1", "periodic");
      checker.report(2, ["b-2"]);
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      await periodicB.result;
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({ ids: ["b-1", "b-2"], reason: "visible", userAction: true });
    } finally {
      checker.stop();
    }
  });

  it("reconcile() continues past budget-exhausted repos to batch newly visible siblings into an already-queued repo", async () => {
    const batches: string[][] = [];
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      repositoryFor: (id) => (id.startsWith("low-") ? "repo-low" : `repo-${id}`),
      check: async (ids) => {
        batches.push([...ids]);
        return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
      }
    });
    try {
      // Interact with repo-low first, then r1, r2, r3 (higher MRU).
      checker.noteUserInteraction("repo-low");
      await vi.advanceTimersByTimeAsync(10);
      checker.noteUserInteraction("repo-r1");
      await vi.advanceTimersByTimeAsync(10);
      checker.noteUserInteraction("repo-r2");
      await vi.advanceTimersByTimeAsync(10);
      checker.noteUserInteraction("repo-r3");

      // Drain 2 of 3 tokens via direct selections on r1 and r2, leaving 1 token.
      await checker.request("r1", "selected").result;
      await checker.request("r2", "selected").result;
      batches.length = 0;

      // Queue repo-low (consumes the 1 pending budget slot), then bring higher-MRU r3 AND
      // a second worktree of repo-low into view before debounce fires.
      checker.report(1, ["low-1"]);
      checker.report(1, ["r3", "low-1", "low-2"]);
      await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
      expect(batches).toEqual([["low-1", "low-2"]]);
    } finally {
      checker.stop();
    }
  });

  it("scaling: reconcile resolves each visible worktree at most once and bounds syncedKeys under long-session branch churn", async () => {
    // 1. reconcile() lookup bound: at most 1 repositoryFor/resolveRepository call per visible row.
    for (const W of [25, 50, 100]) {
      let repoForCalls = 0;
      let resolveCalls = 0;
      const checker = new RemoteTipChecker({
        isFocused: () => true,
        repositoryFor: (id) => {
          repoForCalls += 1;
          return `repo-${Number(id.slice(2)) % 5}`;
        },
        keyFor: (id) => `${id}\0main`,
        resolveRepository: (repo) => {
          resolveCalls += 1;
          return `/canon/${repo}`;
        },
        check: async (ids) => new Map(ids.map((id) => [id, ok({ status: "checked" as const })]))
      });
      try {
        for (let r = 0; r < 100; r += 1) {
          checker.noteRepositoryChecked(`repo-${r}`, { full: false, userAction: false });
        }
        for (let r = 0; r < 5; r += 1) checker.noteUserInteraction(`repo-${r}`);
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        repoForCalls = 0;
        resolveCalls = 0;
        checker.report(1, Array.from({ length: W }, (_, i) => `wt${i}`));
        expect(repoForCalls).toBe(W);
        expect(resolveCalls).toBe(W);
      } finally {
        checker.stop();
      }
    }

    // 2. Long-session branch churn does not leak expired syncedKeys entries.
    const churnChecker = new RemoteTipChecker({
      isFocused: () => true,
      repositoryFor: (id) => `repo-${id.split("-")[0]}`,
      check: async (ids) => new Map(ids.map((id) => [id, ok({ status: "checked" as const })]))
    });
    try {
      for (let cycle = 0; cycle < 50; cycle += 1) {
        await vi.advanceTimersByTimeAsync(15 * MINUTE);
        for (let r = 0; r < 20; r += 1) {
          churnChecker.noteRepositoryChecked(`repo-r${r}`, {
            full: false,
            changed: false,
            userAction: false,
            worktreeKeys: [`r${r}-wt\0branch-${cycle}`]
          });
        }
      }
      const internal = churnChecker as unknown as {
        syncedKeys?: Map<unknown, unknown>;
        syncedKeysByRepo?: Map<string, Map<unknown, unknown>>;
      };
      const retained = internal.syncedKeys !== undefined
        ? internal.syncedKeys.size
        : [...(internal.syncedKeysByRepo?.values() ?? [])].reduce((sum, m) => sum + m.size, 0);
      expect(retained).toBe(20);
    } finally {
      churnChecker.stop();
    }
  });
});
