// @vitest-environment jsdom

import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BulkSyncProgress,
  BulkSyncRepoResult,
  BulkSyncSummary,
  Repo
} from "@pwrgit/shared";

const { dispatch, subscribe } = vi.hoisted(() => ({
  dispatch: vi.fn(),
  subscribe: vi.fn()
}));
vi.mock("../../lib/pwrgit", () => ({ dispatch, subscribe }));

import { BulkSyncDialog } from "./BulkSyncDialog";
import { BULK_SYNC_VIEW_KEY, FETCH_INTERVAL_KEY } from "./bulk-sync-prefs";
import { useBulkSyncRun } from "./useBulkSyncRun";

const repos: Repo[] = [
  {
    id: "repo-safe",
    name: "safe",
    path: "/repos/safe",
    profileId: "profile-1",
    pinned: false,
    worktrees: []
  },
  {
    id: "repo-partial",
    name: "partial",
    path: "/repos/partial",
    profileId: "profile-1",
    pinned: false,
    worktrees: []
  }
];

function counts(results: BulkSyncRepoResult[]): BulkSyncSummary["counts"] {
  return {
    repos: {
      success: results.filter((repo) => repo.outcome === "success").length,
      partial: results.filter((repo) => repo.outcome === "partial").length,
      skipped: 0,
      failed: 0,
      cancelled: 0
    },
    remotes: { fetched: 2, skipped: 0, failed: 0, cancelled: 0 },
    worktrees: {
      updated: 1,
      upToDate: 0,
      nothingToPull: 0,
      skipped: 1,
      failed: 0,
      cancelled: 0
    }
  };
}

function summary(results: BulkSyncRepoResult[]): BulkSyncSummary {
  return {
    operationId: "operation-1",
    mode: "soft-pull",
    cancelled: false,
    startedAt: "2026-08-23T12:00:00.000Z",
    finishedAt: "2026-08-23T12:00:01.000Z",
    counts: counts(results),
    results
  };
}

const safeResult: BulkSyncRepoResult = {
  repoId: "repo-safe",
  name: "safe",
  path: "/repos/safe",
  outcome: "success",
  remotes: [{ remote: "origin", outcome: "fetched" }],
  worktrees: [
    {
      worktreeId: "wt-safe",
      branch: "main",
      path: "/repos/safe",
      outcome: "updated",
      beforeHead: "a",
      afterHead: "b"
    }
  ]
};

function detachedSkips(count: number): BulkSyncRepoResult["worktrees"] {
  return Array.from({ length: count }, (_, i) => ({
    worktreeId: `detached-${i}`,
    branch: "(detached)",
    path: `/repos/detached-${i}`,
    outcome: "skipped",
    reason: "detached_head"
  }));
}

const partialResult: BulkSyncRepoResult = {
  repoId: "repo-partial",
  name: "partial",
  path: "/repos/partial",
  outcome: "partial",
  remotes: [{ remote: "origin", outcome: "fetched" }],
  worktrees: [
    {
      worktreeId: "wt-dirty",
      branch: "feature/local-work",
      path: "/repos/partial",
      outcome: "skipped",
      reason: "dirty",
      message: "The worktree has uncommitted or untracked changes."
    }
  ]
};

const failedResult: BulkSyncRepoResult = {
  repoId: "repo-safe",
  name: "safe",
  path: "/repos/safe",
  outcome: "failed",
  message: "Git could not fetch this repository.",
  remotes: [
    {
      remote: "origin",
      outcome: "failed",
      message: "The remote did not respond."
    }
  ],
  worktrees: []
};

let container: HTMLDivElement;
let root: Root;
let progressHandler: ((event: BulkSyncProgress) => void) | undefined;

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function ScheduledSync() {
  const bulk = useBulkSyncRun({ profileId: "profile-1", repos, recentRepos: repos });
  const run = bulk.run;
  return <>
    <button onClick={bulk.runFace}>Sync</button>
    {run && <BulkSyncDialog
      key={run.key}
      profileId="profile-1"
      repos={run.repos}
      mode={run.mode}
      automatic={run.auto}
      platform="darwin"
      view={run.view}
      onViewChange={bulk.setView}
      onFinished={bulk.finish}
      onClose={bulk.close}
    />}
  </>;
}

async function expectCancelKeepsRunLive(cancelAfter: number, finishAfter: number, view: "dialog" | "toast") {
  const bulk = deferred<{ ok: true; value: BulkSyncSummary }>();
  const cancel = deferred<{ ok: false; error: { kind: "remote"; code: string; message: string } }>();
  const launches = () => dispatch.mock.calls.filter(([command]) => command === "remote:bulkSync");
  const button = (name: string) => [...container.querySelectorAll("button")].find(
    (element) => (element.getAttribute("aria-label") ?? element.textContent) === name
  );
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  vi.useFakeTimers();
  window.localStorage.setItem(FETCH_INTERVAL_KEY, "1");
  dispatch.mockImplementation((command: string) => command === "remote:bulkSync" ? bulk.promise : cancel.promise);
  try {
    await act(async () => root.render(<ScheduledSync />));
    await advance(60_000);
    await act(async () => button("Sync")!.click());
    if (view === "toast") await act(async () => button("Minimise to a toast")!.click());
    await advance(cancelAfter);
    await act(async () => button("Cancel")!.click());
    await act(async () => cancel.resolve({
      ok: false, error: { kind: "remote", code: "unavailable", message: "Cancellation request failed." }
    }));

    expect(container.textContent).toContain("Cancellation request failed.");
    if (view === "toast") {
      const toast = container.querySelector(".bulk-sync-toast");
      expect(toast?.textContent).toContain("0 of 2");
      await act(async () => {
        progressHandler?.({
          operationId: launches()[0]![1].operationId,
          mode: "fetch",
          phase: "repo_completed",
          totalRepos: 2,
          completedRepos: 1,
          repoId: failedResult.repoId,
          repoName: failedResult.name,
          result: failedResult
        });
        vi.advanceTimersToNextFrame();
      });
      expect(toast?.textContent).toContain("1 of 2 · 1 failed");
      expect(toast?.textContent).toContain("Cancellation request failed.");
    }

    // Opening the live run again cannot dispatch a replacement before the original reply.
    await act(async () => button("Sync")!.click());
    await advance(finishAfter);
    expect(launches()).toHaveLength(1);
    expect(button("Cancel")?.disabled).toBe(false);

    await act(async () => bulk.resolve({ ok: true, value: summary([safeResult]) }));
    await act(async () => button("Close")!.click());
    await advance(59_999);
    expect(launches()).toHaveLength(1);
    await advance(1);
    expect(launches()).toHaveLength(2);
  } finally {
    await act(async () => root.render(null));
    vi.useRealTimers();
    window.localStorage.removeItem(FETCH_INTERVAL_KEY);
    window.localStorage.removeItem(BULK_SYNC_VIEW_KEY);
    dispatch.mockClear();
  }
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  progressHandler = undefined;
  subscribe.mockImplementation(
    (_channel: string, handler: (event: BulkSyncProgress) => void) => {
      progressHandler = handler;
      return vi.fn();
    }
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  dispatch.mockReset();
  subscribe.mockReset();
  vi.useRealTimers();
});

describe("BulkSyncDialog", () => {
  it("waits for the original run and its full cooldown after a failed cancel request", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 0, max: 60_000 }),
      fc.integer({ min: 12_001, max: 2 * 60_000 }),
      fc.constantFrom("dialog", "toast"),
      expectCancelKeepsRunLive
    ), { numRuns: 20 });
  });

  it.each(["dialog", "toast"] as const)("keeps live progress when Cancel fails in the %s", async (view) => {
    await expectCancelKeepsRunLive(0, 12_001, view);
  });

  it("shows native Windows paths while keeping Git paths in the results", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const bulk = deferred<{ ok: true; value: BulkSyncSummary }>();
    dispatch.mockReturnValue(bulk.promise);
    const windowsRepo = { ...repos[0]!, path: "C:/PwrLab/repos/PwrGit" };
    await act(async () => {
      root.render(
        <BulkSyncDialog
          profileId="profile-1"
          repos={[windowsRepo]}
          mode="soft-pull"
          platform="win32"
          onClose={vi.fn()}
        />
      );
    });

    const operationId = dispatch.mock.calls[0]?.[1].operationId as string;
    await act(async () => {
      progressHandler?.({
        operationId,
        mode: "soft-pull",
        phase: "repo_started",
        totalRepos: 1,
        completedRepos: 0,
        repoId: windowsRepo.id,
        repoName: windowsRepo.name
      });
      vi.advanceTimersToNextFrame();
    });
    expect(
      container.querySelector(".bulk-sync__status-copy")?.textContent
    ).toContain("C:\\PwrLab\\repos\\PwrGit");
    expect(container.querySelector(".bulk-sync__repo small")?.textContent).toBe(
      "C:\\PwrLab\\repos\\PwrGit"
    );

    await act(async () => {
      bulk.resolve({
        ok: true,
        value: summary([{ ...safeResult, path: windowsRepo.path }])
      });
      await bulk.promise;
    });
    expect(container.querySelector(".bulk-sync__repo small")?.textContent).toBe(
      "C:\\PwrLab\\repos\\PwrGit"
    );
  });

  it("starts only one Git operation through the app's StrictMode mount cycle", async () => {
    const empty = summary([]);
    dispatch.mockResolvedValue({ ok: true, value: empty });
    await act(async () => {
      root.render(
        <StrictMode>
          <BulkSyncDialog
            profileId="profile-1"
            repos={[]}
            mode="fetch"
            platform="darwin"
            onClose={vi.fn()}
          />
        </StrictMode>
      );
    });

    expect(
      dispatch.mock.calls.filter(([command]) => command === "remote:bulkSync")
    ).toHaveLength(1);
    expect(
      dispatch.mock.calls.filter(
        ([command]) => command === "remote:cancelBulkSync"
      )
    ).toHaveLength(0);
  });

  async function startPull(totalWorktrees: number): Promise<BulkSyncProgress> {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    dispatch.mockReturnValue(new Promise(() => {}));
    await act(async () => {
      root.render(
        <BulkSyncDialog profileId="profile-1" repos={repos} mode="soft-pull" platform="darwin" onClose={vi.fn()} />
      );
    });
    const operationId = dispatch.mock.calls[0]?.[1].operationId as string;
    return {
      operationId, mode: "soft-pull", phase: "repo_progress", totalRepos: 2,
      completedRepos: 0, repoId: "repo-safe", totalWorktrees
    };
  }

  it("counts unique checks and lists only the latest visible result for each worktree", async () => {
    const update = await startPull(8);
    const trees = detachedSkips(8);
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({
        id: fc.integer({ min: 0, max: 7 }),
        detached: fc.boolean()
      }), { minLength: 1, maxLength: 40 }),
      async (events) => {
        await act(async () => {
          progressHandler?.({ ...update, phase: "repo_started" });
          for (const { id, detached } of events) {
            const tree = trees[id]!;
            progressHandler?.({ ...update, worktreeResult: detached ? tree : {
              ...tree, branch: `topic-${id}`, reason: "dirty"
            } });
          }
          vi.advanceTimersToNextFrame();
        });
        const keys = events.map(({ id }) => id);
        const expected = events.flatMap(({ id, detached }, i) =>
          !detached && keys.lastIndexOf(id) === i ? [`topic-${id}`] : []
        );
        const card = container.querySelector(".bulk-sync__repo.is-running")!;
        expect(card.textContent).toContain(`${new Set(keys).size} of 8 worktrees checked`);
        const names = (selector: string) =>
          Array.from(card.querySelectorAll(`${selector} li strong`), (node) => node.textContent);
        expect(names(".bulk-sync__completed")).toEqual(expected);
        expect(names(".bulk-sync__recent")).toEqual(expected.slice(-3));
      }
    ), { numRuns: 50 });
  });

  it.each([32, 64, 128])("processes %i detached completions with linear work", async (count) => {
    const update = await startPull(count);
    let reads = 0;
    await act(async () => {
      for (const tree of detachedSkips(count)) {
        const worktreeResult = {
          ...tree,
          get worktreeId() {
            reads++;
            return tree.worktreeId;
          }
        };
        progressHandler?.({ ...update, worktreeResult });
      }
      vi.advanceTimersToNextFrame();
    });
    expect(container.textContent).toContain(`${count} of ${count} worktrees checked`);
    expect(reads).toBeLessThanOrEqual(3 * count);
  });

  it.each([4, 8, 16])("keeps the same actionable details with %i detached HEAD skips", async (count) => {
    const run = summary([safeResult, {
      ...partialResult,
      worktrees: [...detachedSkips(count), ...partialResult.worktrees]
    }]);
    run.counts.worktrees.nothingToPull = count;
    dispatch.mockResolvedValue({ ok: true, value: run });
    await act(async () => {
      root.render(
        <BulkSyncDialog
          profileId="profile-1"
          repos={repos}
          mode="soft-pull"
          platform="darwin"
          onClose={vi.fn()}
        />
      );
    });

    const card = container.querySelector(".bulk-sync__repo.is-partial");
    expect(card?.querySelectorAll(".bulk-sync__details li")).toHaveLength(1);
    expect(card?.textContent).toContain("feature/local-work");
    expect(card?.textContent).toContain("· 1 skipped");
    expect(container.textContent).toContain(`${count} with nothing to pull`);
  });

  it("streams per-repository progress and explains conservative skips", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const bulk = deferred<{ ok: true; value: BulkSyncSummary }>();
    dispatch.mockImplementation((command: string) =>
      command === "remote:bulkSync"
        ? bulk.promise
        : Promise.resolve({ ok: true, value: { cancelled: true } })
    );
    await act(async () => {
      root.render(
        <BulkSyncDialog
          profileId="profile-1"
          repos={repos}
          mode="soft-pull"
          platform="darwin"
          onClose={vi.fn()}
        />
      );
    });

    expect(container.textContent).toContain("Pull all repositories");
    expect(dispatch).toHaveBeenCalledWith(
      "remote:bulkSync",
      expect.objectContaining({ profileId: "profile-1", mode: "soft-pull" })
    );
    const operationId = dispatch.mock.calls[0]?.[1].operationId as string;
    await act(async () => {
      progressHandler?.({
        operationId,
        mode: "soft-pull",
        phase: "repo_started",
        totalRepos: 2,
        completedRepos: 0,
        repoId: "repo-safe",
        repoName: "safe"
      });
      vi.advanceTimersToNextFrame();
    });
    const status = container.querySelector(".bulk-sync__status");
    expect(status?.classList).toContain("is-live");
    expect(status?.textContent).toContain("Checking safe");
    expect(status?.textContent).toContain("/repos/safe");
    expect(status?.textContent).toContain("0 of 2 repositories");
    expect(status?.textContent).toContain("1 in flight · 1 queued");
    expect(status?.hasAttribute("aria-busy")).toBe(false);
    expect(
      status?.querySelector(".bulk-sync__status-copy > span")?.classList
    ).toContain("selectable");
    expect(container.querySelector(".bulk-sync__repos")?.contains(status)).toBe(
      false
    );
    // The live region is the words; a clock inside an atomic region would be
    // re-announced every second.
    const live = status?.querySelector('[role="status"]');
    expect(live?.getAttribute("aria-atomic")).toBe("true");
    expect(live?.textContent).toContain("Checking safe");
    expect(live?.querySelector(".bulk-sync__time")).toBeNull();
    expect(status?.querySelector(".bulk-sync__time")?.textContent).toContain(
      "elapsed"
    );
    const bar = status?.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuemax")).toBe("2");
    expect(bar?.getAttribute("aria-valuenow")).toBe("0");
    expect(bar?.querySelector(".is-in-flight")?.classList).not.toContain(
      "is-empty"
    );
    expect(bar?.querySelector(".is-success")?.classList).toContain("is-empty");
    expect(
      container.querySelector(".bulk-sync__repo-status.is-running")?.textContent
    ).toBe("Checking…");

    const update: BulkSyncProgress = {
      operationId,
      mode: "soft-pull",
      phase: "repo_progress",
      totalRepos: 2,
      completedRepos: 0,
      repoId: "repo-safe",
      totalWorktrees: 40,
      detail: "feature/next: Checking for uncommitted changes…",
      worktreePath: "/repos/safe-next"
    };
    await act(async () => {
      progressHandler?.({ ...update, remoteResult: safeResult.remotes[0]! });
      progressHandler?.({ ...update, worktreeResult: safeResult.worktrees[0]! });
      // Duplicate deliveries do not inflate the count, and another window's
      // operation must not replace this repository's current step.
      progressHandler?.({ ...update, worktreeResult: safeResult.worktrees[0]! });
      for (const worktreeResult of detachedSkips(3)) {
        progressHandler?.({ ...update, worktreeResult });
      }
      progressHandler?.({ ...update, operationId: "elsewhere", detail: "Wrong operation" });
      vi.advanceTimersToNextFrame();
    });
    const runningRepo = container.querySelector(".bulk-sync__repo.is-running");
    expect(runningRepo?.textContent).toContain(update.detail);
    expect(runningRepo?.textContent).toContain("/repos/safe-next");
    expect(runningRepo?.textContent).toContain("4 of 40 worktrees checked");
    expect(runningRepo?.textContent).not.toContain("(detached)");
    expect(runningRepo?.querySelector(".bulk-sync__recent")?.textContent).toContain("main: fast-forwarded");
    expect(runningRepo?.textContent).toContain("Completed tasks (2)");
    expect(runningRepo?.textContent).toContain("origin: fetched");
    expect(runningRepo?.textContent).toContain("main: fast-forwarded");
    expect(container.textContent).not.toContain("Wrong operation");
    expect(status?.textContent).toContain("0 of 2 repositories");

    await act(async () => {
      progressHandler?.({
        operationId,
        mode: "soft-pull",
        phase: "repo_completed",
        totalRepos: 2,
        completedRepos: 1,
        repoId: "repo-safe",
        repoName: "safe",
        result: safeResult
      });
      vi.advanceTimersToNextFrame();
    });
    expect(container.textContent).toContain("1 updated");
    expect(container.textContent).toContain("1 of 2 repositories");
    expect(container.textContent).toContain("0 in flight · 1 queued");
    expect(
      container.querySelector(".bulk-sync__legend-item.is-success")?.textContent
    ).toBe("1 success");
    expect(
      container
        .querySelector('.bulk-sync__bar[role="progressbar"]')
        ?.getAttribute("aria-valuetext")
    ).toBe("1 of 2 repositories finished");
    expect(
      container.querySelector(".bulk-sync__repo-status.is-success")?.textContent
    ).toBe("success");

    await act(async () => {
      bulk.resolve({ ok: true, value: summary([safeResult, partialResult]) });
      await bulk.promise;
    });
    expect(container.textContent).toContain("1 skipped");
    expect(container.textContent).toContain("feature/local-work");
    expect(container.textContent).toContain("uncommitted changes");
    expect(container.querySelector(".bulk-sync__repo.is-partial")).not.toBeNull();
    // The same card is now the receipt: the bar stays, the live parts go.
    const receipt = container.querySelector(".bulk-sync__status");
    expect(receipt?.classList).not.toContain("is-live");
    expect(receipt?.querySelector("strong")?.textContent).toBe("Finished");
    expect(receipt?.querySelector(".bulk-sync__spinner")).toBeNull();
    expect(receipt?.querySelector(".bulk-sync__mark.is-ok")).not.toBeNull();
    expect(receipt?.querySelector(".bulk-sync__time")?.textContent).toBe(
      "took 1s"
    );
    expect(
      receipt?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")
    ).toBe("2");
    expect(receipt?.textContent).toContain("2 repositories");
    expect(receipt?.textContent).not.toContain("in flight");
    expect(
      container.querySelector(".bulk-sync__repo-status.is-partial")?.textContent
    ).toBe("partial");
  });

  it("requests cooperative cancellation and keeps results visible until close", async () => {
    const bulk = deferred<{ ok: true; value: BulkSyncSummary }>();
    dispatch.mockImplementation((command: string) =>
      command === "remote:bulkSync"
        ? bulk.promise
        : Promise.resolve({ ok: true, value: { cancelled: true } })
    );
    await act(async () => {
      root.render(
        <BulkSyncDialog
          profileId="profile-1"
          repos={repos}
          mode="fetch"
          platform="darwin"
          onClose={vi.fn()}
        />
      );
    });
    const cancel = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Cancel"
    );
    expect(cancel).toBeDefined();
    expect(document.activeElement).toBe(cancel);
    await act(async () => cancel!.click());

    expect(dispatch).toHaveBeenCalledWith(
      "remote:cancelBulkSync",
      expect.objectContaining({ operationId: expect.any(String) })
    );
    expect(container.textContent).toContain("Cancelling…");
    const status = container.querySelector(".bulk-sync__status");
    expect(status?.textContent).toContain(
      "Cancelling after the current Git command…"
    );
    expect(status?.textContent).toContain("0 stopping · 2 won't start");
    // Nothing is left to estimate once the run is winding down.
    expect(status?.querySelector(".bulk-sync__time")?.textContent).not.toContain(
      "left"
    );
  });

  it("keeps focus in the dialog when the run ends and Cancel goes", async () => {
    const bulk = deferred<{ ok: true; value: BulkSyncSummary }>();
    dispatch.mockImplementation((command: string) =>
      command === "remote:bulkSync" ? bulk.promise : Promise.resolve({ ok: true, value: { cancelled: true } })
    );
    await act(async () => {
      root.render(
        <BulkSyncDialog profileId="profile-1" repos={repos} mode="soft-pull" platform="darwin" onClose={vi.fn()} />
      );
    });
    expect(document.activeElement?.textContent).toContain("Cancel");
    await act(async () => bulk.resolve({ ok: true, value: summary([safeResult, partialResult]) }));
    expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
  });

  it("offers an estimate once three repositories and five seconds are in", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval"],
      now: new Date("2026-09-25T12:00:00.000Z")
    });
    try {
      const four: Repo[] = ["a", "b", "c", "d"].map((name) => ({
        ...repos[0]!,
        id: `repo-${name}`,
        name,
        path: `/repos/${name}`
      }));
      dispatch.mockImplementation((command: string) =>
        command === "remote:bulkSync"
          ? new Promise(() => {})
          : Promise.resolve({ ok: true, value: { cancelled: true } })
      );
      await act(async () => {
        root.render(
          <BulkSyncDialog
            profileId="profile-1"
            repos={four}
            mode="soft-pull"
            platform="darwin"
            onClose={vi.fn()}
          />
        );
      });
      const operationId = dispatch.mock.calls[0]?.[1].operationId as string;
      const time = () =>
        container.querySelector(".bulk-sync__time")?.textContent ?? "";

      await act(async () => {
        for (const [index, repo] of four.slice(0, 2).entries()) {
          progressHandler?.({
            operationId,
            mode: "soft-pull",
            phase: "repo_completed",
            totalRepos: 4,
            completedRepos: index + 1,
            repoId: repo.id,
            repoName: repo.name,
            result: { ...safeResult, repoId: repo.id, name: repo.name }
          });
        }
        vi.advanceTimersByTime(6_000);
      });
      // Two finished is not enough evidence, however long it has taken.
      expect(time()).toBe("6s elapsed");

      await act(async () => {
        progressHandler?.({
          operationId,
          mode: "soft-pull",
          phase: "repo_completed",
          totalRepos: 4,
          completedRepos: 3,
          repoId: "repo-c",
          repoName: "c",
          result: { ...safeResult, repoId: "repo-c", name: "c" }
        });
        vi.advanceTimersByTime(1_000);
      });
      // 3 finished in 7s leaves one more at the same rate: ~2.3s.
      expect(time()).toBe("7s elapsed · a few seconds left");

      const cancel = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Cancel"
      );
      await act(async () => cancel!.click());
      expect(time()).toBe("7s elapsed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a cancelled run with the undone repositories in the bar", async () => {
    const cancelledResult: BulkSyncRepoResult = {
      ...partialResult,
      outcome: "cancelled",
      remotes: [],
      worktrees: []
    };
    dispatch.mockResolvedValue({
      ok: true,
      value: {
        ...summary([safeResult, cancelledResult]),
        cancelled: true
      }
    });
    await act(async () => {
      root.render(
        <BulkSyncDialog
          profileId="profile-1"
          repos={repos}
          mode="soft-pull"
          platform="darwin"
          onClose={vi.fn()}
        />
      );
    });

    const status = container.querySelector(".bulk-sync__status");
    expect(status?.querySelector("strong")?.textContent).toBe("Cancelled");
    expect(status?.querySelector(".bulk-sync__mark.is-cancelled")).not.toBeNull();
    expect(
      status?.querySelector(".bulk-sync__legend-item.is-cancelled")?.textContent
    ).toBe("1 cancelled");
    const bar = status?.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("2");
    expect(bar?.getAttribute("aria-valuetext")).toBe(
      "2 of 2 repositories finished, 1 cancelled"
    );
    expect(
      (bar?.querySelector(".is-cancelled") as HTMLElement | null)?.style.flexGrow
    ).toBe("1");
  });

  it("marks a finished fetch with a broken remote as failed", async () => {
    // Fetch reports a broken remote inside a `partial` repository, so the
    // repository outcomes alone would draw a green mark beside "1 failed".
    const brokenRemote: BulkSyncRepoResult = {
      ...partialResult,
      remotes: [
        { remote: "origin", outcome: "fetched" },
        { remote: "broken", outcome: "failed", message: "No such remote." }
      ],
      worktrees: []
    };
    const fetchSummary = summary([brokenRemote]);
    dispatch.mockResolvedValue({
      ok: true,
      value: {
        ...fetchSummary,
        mode: "fetch",
        counts: {
          ...fetchSummary.counts,
          remotes: { fetched: 1, skipped: 0, failed: 1, cancelled: 0 }
        }
      }
    });
    await act(async () => {
      root.render(
        <BulkSyncDialog
          profileId="profile-1"
          repos={[repos[1]!]}
          mode="fetch"
          platform="darwin"
          onClose={vi.fn()}
        />
      );
    });

    const status = container.querySelector(".bulk-sync__status");
    expect(status?.textContent).toContain("1 remote fetched · 1 failed");
    expect(status?.querySelector(".bulk-sync__mark.is-failed")).not.toBeNull();
    expect(
      status?.querySelector(".bulk-sync__legend-item.is-partial")?.textContent
    ).toBe("1 partial");
  });

  it.each(["partial", "skipped"] as const)("shows held-back branch names on a %s repository", async (outcome) => {
    const fetchSummary = summary([{
      ...partialResult,
      outcome,
      remotes: [{
        remote: "upstream",
        outcome: outcome === "partial" ? "fetched" : "skipped",
        heldBackBranches: ["team/Quick-CI", "team/quick-ci"],
        message: "Branch names collide on this filesystem. Held back team/Quick-CI, team/quick-ci."
      }],
      worktrees: []
    }]);
    dispatch.mockResolvedValue({ ok: true, value: {
      ...fetchSummary, mode: "fetch",
      counts: { ...fetchSummary.counts, remotes: {
        fetched: outcome === "partial" ? 1 : 0,
        skipped: outcome === "partial" ? 0 : 1,
        failed: 0, cancelled: 0
      } }
    } });
    await act(async () => {
      root.render(
        <BulkSyncDialog
          profileId="profile-1"
          repos={[repos[1]!]}
          mode="fetch"
          platform="darwin"
          onClose={vi.fn()}
        />
      );
    });

    const repo = container.querySelector(`.bulk-sync__repo.is-${outcome}`);
    expect(repo?.textContent).toContain(outcome === "partial" ? "1 fetched" : "1 skipped");
    if (outcome === "skipped") expect(container.querySelector(".bulk-sync__status")?.textContent).toContain("0 remotes fetched · 1 skipped");
    expect(container.querySelector(".bulk-sync__status")?.textContent).not.toContain("by configuration");
    expect(repo?.querySelector(".bulk-sync__details")?.textContent)
      .toContain("upstream: Branch names collide on this filesystem. Held back team/Quick-CI, team/quick-ci.");
  });

  it("keeps terminal failures distinct while another repository is active", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const bulk = deferred<{ ok: true; value: BulkSyncSummary }>();
    dispatch.mockImplementation((command: string) =>
      command === "remote:bulkSync"
        ? bulk.promise
        : Promise.resolve({ ok: true, value: { cancelled: true } })
    );
    await act(async () => {
      root.render(
        <BulkSyncDialog
          profileId="profile-1"
          repos={repos}
          mode="fetch"
          platform="darwin"
          onClose={vi.fn()}
        />
      );
    });
    const operationId = dispatch.mock.calls[0]?.[1].operationId as string;

    await act(async () => {
      progressHandler?.({
        operationId,
        mode: "fetch",
        phase: "repo_completed",
        totalRepos: 2,
        completedRepos: 1,
        repoId: "repo-safe",
        repoName: "safe",
        result: failedResult
      });
      progressHandler?.({
        operationId,
        mode: "fetch",
        phase: "repo_started",
        totalRepos: 2,
        completedRepos: 1,
        repoId: "repo-partial",
        repoName: "partial"
      });
      vi.advanceTimersToNextFrame();
    });

    expect(container.querySelector(".bulk-sync__status")?.textContent).toContain(
      "Fetching partial"
    );
    expect(container.textContent).toContain("1 of 2 repositories");
    expect(container.textContent).toContain("1 in flight · 0 queued");
    expect(
      container.querySelector(".bulk-sync__legend-item.is-failed")?.textContent
    ).toBe("1 failed");
    expect(
      container
        .querySelector('.bulk-sync__bar[role="progressbar"]')
        ?.getAttribute("aria-valuetext")
    ).toBe("1 of 2 repositories finished, 1 failed");
    expect(
      container.querySelector(".bulk-sync__repo-status.is-failed")?.textContent
    ).toBe("failed");
    expect(
      container.querySelector(".bulk-sync__repo-status.is-running")?.textContent
    ).toBe("Fetching…");
  });

  it("forwards per-repo fork pull choices and renders fork sync results", async () => {
    window.localStorage.setItem("pwrgit.pullChoice.repo-safe", "source");
    window.localStorage.setItem("pwrgit.forkMovedOn.repo-partial", "tracked");
    const forkResult: BulkSyncRepoResult = {
      repoId: "repo-safe",
      name: "safe",
      path: "/repos/safe",
      outcome: "success",
      remotes: [
        { remote: "origin", outcome: "fetched" },
        { remote: "upstream", outcome: "fetched" }
      ],
      worktrees: [
        {
          worktreeId: "wt-1",
          branch: "main",
          path: "/repos/safe",
          outcome: "updated",
          beforeHead: "1".repeat(40),
          afterHead: "2".repeat(40),
          forkSource: "upstream/main",
          message: "pushed to origin/main, huntharo/main"
        }
      ]
    };
    dispatch.mockResolvedValue({ ok: true, value: summary([forkResult]) });
    try {
      await act(async () => {
        root.render(
          <BulkSyncDialog
            profileId="profile-1"
            repos={repos}
            mode="soft-pull"
            platform="darwin"
            onClose={vi.fn()}
          />
        );
      });
      expect(dispatch).toHaveBeenCalledWith(
        "remote:bulkSync",
        expect.objectContaining({
          mode: "soft-pull",
          forkModes: {
            "repo-safe": "source",
            "repo-partial": "tracked"
          }
        })
      );
      expect(container.textContent).toContain(
        "main: fast-forwarded from upstream/main, pushed to origin/main, huntharo/main"
      );
    } finally {
      window.localStorage.removeItem("pwrgit.pullChoice.repo-safe");
      window.localStorage.removeItem("pwrgit.forkMovedOn.repo-partial");
    }
  });
});
