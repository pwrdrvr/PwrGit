import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  err,
  ok,
  type CloneRepository,
  type ForkStatus,
  type PwrGitError,
  type SshRemoteRecovery
} from "@pwrgit/shared";
import { CommandBus } from "../command-bus";
import { tagAutoChecksFor } from "./tag-auto-check";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import type { DB } from "../persistence/db";
import {
  commitsSince,
  fetchAllRemotes,
  fetchNamedRemote,
  fetchNamedRemotes,
  fetchRemote,
  forkFetchRemotes,
  headCommit,
  inspectRemoteDivergence,
  inspectRemoteReset,
  planPushRefs,
  pullFastForward,
  pushBranchWithLease,
  pushPlannedRefs,
  pushRemote,
  rebaseOntoUpstream,
  resetToRemote,
  resolveForkStatus,
  resolveResetTargets
} from "./git-service";
import {
  PULL_REFRESH_WAIT_LIMIT_MS,
  registerRemoteHandlers
} from "./remote-handlers";
import {
  PULL_RECOVERY_STALL_TIMEOUT_MS,
  PULL_STALL_TIMEOUT_MS,
  PULL_STALL_WARNING_MS
} from "./pull-watchdog";
import {
  applySshRemoteRecovery,
  inspectSshPushRecovery,
  inspectSshRemoteRecovery,
  inspectSshRemotesRecovery,
  testSshRemoteRecovery
} from "./ssh-remote-recovery";
import type { WorktreeRefresher } from "./worktree-handlers";
import type { RepoIndexer } from "./repo-indexer";
import { WorktreeOperationQueue } from "./worktree-operation-queue";
import { AutoFetchCoordinator, resolveCanonicalRepoKey } from "./auto-fetch-coordinator";
import { checkRemoteTips, ensureForkParentRemote } from "./auto-remote-check";
import { execGit } from "./dugite";
import { inspectForkTracking, repairForkTracking } from "./fork-tracking";
import { retrackBranch } from "./branch-tracking";

vi.mock("./fork-tracking", () => ({ inspectForkTracking: vi.fn(), repairForkTracking: vi.fn() }));
vi.mock("./branch-tracking", async (importOriginal) => ({
  ...await importOriginal<typeof import("./branch-tracking")>(),
  retrackBranch: vi.fn()
}));

vi.mock("./git-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./git-service")>();
  return {
    ...actual,
    commitsSince: vi.fn(),
    forkFetchRemotes: vi.fn(),
    headCommit: vi.fn(),
    inspectRemoteDivergence: vi.fn(),
    rebaseOntoUpstream: vi.fn(),
    resolveForkStatus: vi.fn(),
    fetchAllRemotes: vi.fn(),
    fetchNamedRemote: vi.fn(),
    fetchNamedRemotes: vi.fn(),
    fetchRemote: vi.fn(),
    inspectRemoteReset: vi.fn(),
    planPushRefs: vi.fn(),
    pullFastForward: vi.fn(),
    pushBranchWithLease: vi.fn(),
    pushPlannedRefs: vi.fn(),
    pushRemote: vi.fn(),
    resetToRemote: vi.fn(),
    resolveResetTargets: vi.fn()
  };
});

vi.mock("./dugite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./dugite")>();
  return { ...actual, execGit: vi.fn(actual.execGit) };
});
vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("../logs", () => ({ logMain: vi.fn() }));
const { checkSelectedRemoteTips } = vi.hoisted(() => ({ checkSelectedRemoteTips: vi.fn() }));
vi.mock("./auto-remote-check", () => ({
  checkRemoteTips: vi.fn(async (git, worktrees, parent, exclusive, fetched) =>
    new Map(await Promise.all(worktrees.map(async (w: { id: string; path: string; branch: string }) =>
      [w.id, await checkSelectedRemoteTips(git, w.path, w.branch, parent, exclusive, fetched)] as const)))
  ),
  ensureForkParentRemote: vi.fn()
}));
vi.mock("./ssh-remote-recovery", () => ({
  applySshRemoteRecovery: vi.fn(),
  inspectSshPushRecovery: vi.fn(),
  inspectSshRemoteRecovery: vi.fn(),
  inspectSshRemotesRecovery: vi.fn(),
  testSshRemoteRecovery: vi.fn()
}));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Distinct phases one worktree's activity passed through, in order. */
function phasesFrom(
  emit: ReturnType<typeof vi.mocked<typeof emitEvent>>,
  worktreeId: string
): string[] {
  const seen: string[] = [];
  for (const [channel, payload] of emit.mock.calls) {
    if (channel !== "remote:activity") continue;
    const activity = (
      payload as { activities: { worktreeId: string | null; phase: string }[] }
    ).activities.find((entry) => entry.worktreeId === worktreeId);
    if (activity === undefined) continue;
    if (seen.at(-1) !== activity.phase) seen.push(activity.phase);
  }
  return seen;
}

/** The live activity records as of the most recent broadcast. */
function liveActivities(
  emit: ReturnType<typeof vi.mocked<typeof emitEvent>>
): { id: string; kind: string; phase: string; worktreeId: string | null }[] {
  for (let i = emit.mock.calls.length - 1; i >= 0; i -= 1) {
    const [channel, payload] = emit.mock.calls[i]!;
    if (channel !== "remote:activity") continue;
    return (payload as { activities: never[] }).activities;
  }
  return [];
}

describe("remote handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(repairForkTracking).mockResolvedValue(ok(null));
    vi.mocked(inspectForkTracking).mockResolvedValue(ok(null));
    vi.mocked(retrackBranch).mockResolvedValue(ok({ moved: false, copied: null }));
    vi.mocked(checkSelectedRemoteTips).mockResolvedValue(ok("checked"));
    vi.mocked(ensureForkParentRemote).mockResolvedValue(ok(undefined));
    vi.mocked(fetchAllRemotes).mockResolvedValue(ok(undefined));
    vi.mocked(fetchNamedRemote).mockResolvedValue(ok(undefined));
    vi.mocked(fetchNamedRemotes).mockResolvedValue(ok(undefined));
    vi.mocked(fetchRemote).mockResolvedValue(ok(undefined));
    vi.mocked(forkFetchRemotes).mockResolvedValue(null);
    vi.mocked(resolveForkStatus).mockResolvedValue(ok(null));
    vi.mocked(commitsSince).mockResolvedValue(0);
    vi.mocked(headCommit).mockResolvedValue(null);
    vi.mocked(rebaseOntoUpstream).mockResolvedValue(ok(undefined));
    vi.mocked(pushBranchWithLease).mockResolvedValue(ok(undefined));
    vi.mocked(inspectRemoteReset).mockResolvedValue(
      ok({
        snapshot: {
          branch: "main",
          head: "1".repeat(40),
          remoteRef: "refs/remotes/origin/main",
          remoteHead: "2".repeat(40)
        },
        leaving: [],
        arriving: [],
        alignedCommits: [],
        dirty: 0
      })
    );
    vi.mocked(planPushRefs).mockResolvedValue(ok([]));
    vi.mocked(pullFastForward).mockResolvedValue(
      ok({
        fastForwarded: true,
        stashed: false,
        reappliedWithConflicts: false
      })
    );
    vi.mocked(pushPlannedRefs).mockResolvedValue(ok([]));
    vi.mocked(pushRemote).mockResolvedValue(ok(undefined));
    vi.mocked(resetToRemote).mockResolvedValue(ok(undefined));
    vi.mocked(inspectSshPushRecovery).mockResolvedValue(ok(null));
    vi.mocked(inspectSshRemoteRecovery).mockResolvedValue(ok(null));
    vi.mocked(testSshRemoteRecovery).mockResolvedValue(ok(undefined));
    vi.mocked(applySshRemoteRecovery).mockResolvedValue(ok(undefined));
  });

  afterEach(() => vi.useRealTimers());

  it.each(["inspectForkTracking", "repairForkTracking", "retrack"] as const)(
    "finishes Pull and %s when both arrive behind occupied scopes",
    async (command) => {
      vi.useFakeTimers();
      const db = { prepare: (sql: string) => ({ get: () => sql.includes("FROM worktrees")
        ? { path: "/repos/project", repoId: "repo", branch: "main" }
        : { path: "/repos/project", profileId: "profile", name: "project" }
      }) } as unknown as DB;
      const operations = new WorktreeOperationQueue();
      const repositoryGate = deferred();
      const worktreeGate = deferred();
      const repository = operations.runRepository("repo", () => repositoryGate.promise);
      const worktree = operations.run("worktree", () => worktreeGate.promise);
      const bus = new CommandBus();
      registerRemoteHandlers(bus, db, {
        refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn()
      }, operations);

      // Pull queues repository -> worktree. The tracking handler must join
      // the repository queue without reserving the worktree ahead of Pull.
      const pull = bus.dispatch("remote:pull", { worktreeId: "worktree" });
      const tracking = command === "inspectForkTracking"
        ? bus.dispatch("remote:inspectForkTracking", { worktreeId: "worktree" })
        : command === "repairForkTracking"
          ? bus.dispatch("remote:repairForkTracking", { worktreeId: "worktree", branch: "main", upstream: "upstream/main" })
          : bus.dispatch("remote:retrack", {
            worktreeId: "worktree", branch: "main", remote: "origin", remoteBranch: "main",
            head: "1".repeat(40), targetHead: "1".repeat(40), upstreamRef: null, move: "none"
          });
      worktreeGate.resolve();
      await worktree;
      await vi.advanceTimersByTimeAsync(0);
      repositoryGate.resolve();
      await repository;
      await vi.advanceTimersByTimeAsync(0);

      expect(pullFastForward).toHaveBeenCalledTimes(1);
      const service = command === "inspectForkTracking" ? inspectForkTracking
        : command === "repairForkTracking" ? repairForkTracking : retrackBranch;
      expect(service).toHaveBeenCalledTimes(1);
      expect((await pull).ok).toBe(true);
      expect((await tracking).ok).toBe(true);
      expect(liveActivities(vi.mocked(emitEvent))).toEqual([]);
    }
  );

  const trackingOffer = {
    branch: "main", upstream: "upstream/main", upstreamRemote: "upstream", target: "origin/main",
    parent: "team/widget", targets: [{ remote: "origin", nameWithOwner: "me/widget", ref: "origin/main" }]
  };

  it("offers another fork only when the forge confirms it forks the same parent and takes your pushes", async () => {
    const rows = new Map([["wt-a", { path: "/a/main", repoId: "repo-a", branch: "main" }]]);
    const db = { prepare: () => ({ get: (id: string) => rows.get(id) }) } as unknown as DB;
    const identity = {
      host: "github" as const, hostname: "github.com", owner: "me", name: "widget",
      nameWithOwner: "me/widget", visibility: "public" as const,
      parent: { nameWithOwner: "team/widget", url: "https://github.com/team/widget" }
    };
    const candidate = (owner: string) => ({ remote: owner, nameWithOwner: `${owner}/widget`, ref: `${owner}/main` });
    vi.mocked(inspectForkTracking).mockResolvedValueOnce(ok({
      offer: trackingOffer,
      candidates: ["lumen", "readonly", "stranger", "unknown", "broken"].map(candidate)
    }));
    const parent = { nameWithOwner: "Team/Widget", url: "https://github.com/team/widget" };
    const answers: Record<string, unknown> = {
      "lumen/widget": { viewerCanPush: true, parent },
      "readonly/widget": { viewerCanPush: false, parent },
      "stranger/widget": { viewerCanPush: true, parent: { nameWithOwner: "other/widget", url: "" } },
      "unknown/widget": { parent }
    };
    let inFlight = 0;
    let most = 0;
    const viewForgeRepo = vi.fn(async (_identity: unknown, slug: string) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      if (slug === "broken/widget") throw new Error("forge down");
      return (answers[slug] ?? null) as CloneRepository | null;
    });
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() },
      new WorktreeOperationQueue(), undefined, undefined, () => identity, undefined, viewForgeRepo);
    expect(await bus.dispatch("remote:inspectForkTracking", { worktreeId: "wt-a" })).toEqual(ok({
      ...trackingOffer, targets: [...trackingOffer.targets, candidate("lumen")]
    }));
    expect(viewForgeRepo.mock.calls.map(([asked, slug]) => [asked, slug])).toEqual(
      ["lumen", "readonly", "stranger", "unknown", "broken"].map((owner) => [identity, `${owner}/widget`])
    );
    // Each read is a CLI process: a checkout full of remotes must not spawn
    // them all at once.
    expect(most).toBe(3);
  });

  it("coalesces fork tracking inspections and keeps identical branch names in two profiles separate", async () => {
    const rows = new Map([
      ["wt-a", { path: "/a/main", repoId: "repo-a", branch: "main" }],
      ["wt-b", { path: "/b/main", repoId: "repo-b", branch: "main" }]
    ]);
    const db = { prepare: () => ({ get: (id: string) => rows.get(id) }) } as unknown as DB;
    const readIdentity = vi.fn(() => undefined);
    const refresher = { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() } satisfies WorktreeRefresher;
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue(), undefined, undefined, readIdentity);
    let release!: () => void;
    vi.mocked(inspectForkTracking).mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(ok({ offer: trackingOffer, candidates: [] }));
    }));
    const first = bus.dispatch("remote:inspectForkTracking", { worktreeId: "wt-a" });
    const same = bus.dispatch("remote:inspectForkTracking", { worktreeId: "wt-a" });
    const second = bus.dispatch("remote:inspectForkTracking", { worktreeId: "wt-b" });
    await vi.waitFor(() => expect(inspectForkTracking).toHaveBeenCalledTimes(2));
    release();
    expect(await first).toEqual(await same);
    expect(await second).toEqual(ok(null));
    expect(readIdentity.mock.calls).toEqual([["repo-a"], ["repo-b"]]);
    expect(vi.mocked(inspectForkTracking).mock.calls.map(([, path]) => path)).toEqual(["/a/main", "/b/main"]);
    expect(refresher.refreshRepoWorktrees).not.toHaveBeenCalled();
  });

  it("repairs tracking using the selected worktree's repository and identity across profiles", async () => {
    const rows = new Map([
      ["wt-a", { path: "/a/main", repoId: "repo-a", branch: "main" }],
      ["wt-b", { path: "/b/main", repoId: "repo-b", branch: "main" }]
    ]);
    const repos = new Map([
      ["repo-a", { path: "/a", profileId: "profile-a" }],
      ["repo-b", { path: "/b", profileId: "profile-b" }]
    ]);
    const db = { prepare: (sql: string) => ({
      get: (id: string) => sql.includes("FROM worktrees") ? rows.get(id) : repos.get(id)
    }) } as unknown as DB;
    const readIdentity = vi.fn((id: string) => ({
      host: "github" as const, hostname: "github.com", owner: id, name: "widget",
      nameWithOwner: `${id}/widget`, visibility: "public" as const,
      parent: { nameWithOwner: "team/widget", url: "https://github.com/team/widget" }
    }));
    const refresher = { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() } satisfies WorktreeRefresher;
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue(), undefined, undefined, readIdentity);
    for (const suffix of ["a", "b"]) {
      const request = { worktreeId: `wt-${suffix}`, branch: "main", upstream: "upstream/main" };
      expect(await bus.dispatch("remote:repairForkTracking", request)).toEqual(ok(null));
      expect(repairForkTracking).toHaveBeenLastCalledWith(execGit, `/${suffix}/main`, expect.objectContaining({ nameWithOwner: `repo-${suffix}/widget` }), request, undefined);
    }
    expect(readIdentity.mock.calls).toEqual([["repo-a"], ["repo-b"]]);
    expect(refresher.refreshRepoWorktrees.mock.calls).toEqual([["repo-a"], ["repo-b"]]);
    vi.mocked(repairForkTracking).mockResolvedValueOnce(err({ kind: "remote", code: "stale", message: "Changed" }));
    expect((await bus.dispatch("remote:repairForkTracking", { worktreeId: "wt-a", branch: "main", upstream: "upstream/main" })).ok).toBe(false);
    expect(refresher.refreshRepoWorktrees).toHaveBeenCalledTimes(2);
    const calls = vi.mocked(repairForkTracking).mock.calls.length;
    expect((await bus.dispatch("remote:repairForkTracking", { worktreeId: "missing", branch: "main", upstream: "upstream/main" })).ok).toBe(false);
    expect(repairForkTracking).toHaveBeenCalledTimes(calls);
  });

  it("refreshes an unselected visible repo's state and branch index, while selection and hover bypass a fresh cache", async () => {
    vi.useFakeTimers();
    const db = {
      prepare: vi.fn((sql: string) => ({
        get: () => sql.includes("FROM worktrees")
          ? { path: "/repos/visible", repoId: "repo-visible", branch: "main" }
          : { path: "/repos/visible", name: "visible", profileId: "profile-a" }
      }))
    } as unknown as DB;
    const refresher = { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() } satisfies WorktreeRefresher;
    const indexer = { refreshRepoRemoteBranches: vi.fn(async () => ok(undefined)) };
    vi.mocked(checkSelectedRemoteTips).mockImplementation(async (_git, _path, _branch, _parent, _exclusive, fetched) => {
      fetched();
      return ok("checked");
    });
    const bus = new CommandBus();
    const { tipChecker: checker } = registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue(), indexer);
    try {
      checker.noteUserInteraction("repo-visible");
      checker.report(1, ["wt-visible"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(1);
      expect(indexer.refreshRepoRemoteBranches).toHaveBeenCalledExactlyOnceWith("repo-visible");
      expect(refresher.refreshWorktree).toHaveBeenCalledExactlyOnceWith("wt-visible");
      expect(emitEvent).toHaveBeenCalledWith("graph:changed", { repoId: "repo-visible" });
      expect(liveActivities(vi.mocked(emitEvent))).toEqual([]);
      // Hover never opens SSH, and immediate selection within freshness window reuses the check.
      await bus.dispatch("remote:checkSelected", { worktreeId: "wt-visible", intent: "hover" });
      await bus.dispatch("remote:checkSelected", { worktreeId: "wt-visible" });
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(1);
      // Once the freshness window expires, explicit selection refreshes again.
      await vi.advanceTimersByTimeAsync(60_000);
      await bus.dispatch("remote:checkSelected", { worktreeId: "wt-visible" });
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(2);
    } finally {
      checker.stop();
    }
  });

  it("holds back ambient tip fetches for a paused repository, while allowing a deliberate check", async () => {
    vi.useFakeTimers();
    const db = { prepare: (sql: string) => ({ get: (id: string) => {
      if (sql.includes("automatic_sync_pauses")) return id === "paused" ? { paused: 1 } : undefined;
      if (sql.includes("FROM worktrees")) return { path: `/repos/${id}`, repoId: id, branch: "main" };
      return { path: `/repos/${id}`, name: id, profileId: id };
    } }) } as unknown as DB;
    vi.mocked(checkSelectedRemoteTips).mockResolvedValue(ok("checked"));
    const bus = new CommandBus();
    const { tipChecker: checker } = registerRemoteHandlers(bus, db, {
      refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn()
    }, new WorktreeOperationQueue());
    try {
      checker.noteUserInteraction("paused");
      checker.noteUserInteraction("other");
      checker.report(1, ["paused", "other"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(vi.mocked(checkSelectedRemoteTips).mock.calls.map(([, path]) => path)).toEqual(["/repos/other"]);
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "paused" })).toEqual(ok({ status: "checked" }));
      expect(vi.mocked(checkSelectedRemoteTips).mock.calls.map(([, path]) => path)).toEqual(["/repos/other", "/repos/paused"]);
    } finally {
      checker.stop();
    }
  });

  it("checks pause state and acquires locks across every distinct repoId in a canonical batch", async () => {
    vi.useFakeTimers();
    let pauseSibling = true;
    const db = {
      prepare: (sql: string) => ({
        get: (id: string) => {
          if (sql.includes("automatic_sync_pauses")) {
            return id === "repo-b" && pauseSibling ? { paused: 1 } : undefined;
          }
          if (sql.includes("FROM worktrees")) {
            return id === "wt-a"
              ? { path: "/repos/shared", repoId: "repo-a", branch: "main" }
              : { path: "/repos/shared", repoId: "repo-b", branch: "topic" };
          }
          return { path: "/repos/shared", name: id, profileId: id };
        }
      })
    } as unknown as DB;
    const operations = new WorktreeOperationQueue();
    let fetchRan = false;
    vi.mocked(checkSelectedRemoteTips).mockImplementation(async (_git, _path, _branch, _parent, exclusive) =>
      exclusive(async () => {
        fetchRan = true;
        return ok("checked" as const);
      })
    );
    const bus = new CommandBus();
    const { tipChecker: checker } = registerRemoteHandlers(bus, db, {
      refreshWorktree: vi.fn(),
      refreshRepoWorktrees: vi.fn()
    }, operations);
    let releaseRepoB!: () => void;
    try {
      // 1. repo-a is first in the batch and unpaused, repo-b is paused -> ambient batch must pause.
      checker.noteUserInteraction("repo-a");
      checker.report(1, ["wt-a", "wt-b"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(checkSelectedRemoteTips).not.toHaveBeenCalled();

      // 2. Unpause repo-b, hold repo-b's repository lock, and trigger a canonical batch
      // starting with wt-a (repo-a) + wt-b (repo-b). `exclusive` must wait for repo-b's lock.
      pauseSibling = false;
      const heldB = operations.runRepository("repo-b", () => new Promise<void>((resolve) => {
        releaseRepoB = resolve;
      }));
      checker.report(1, ["wt-a", "wt-b"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(2);
      expect(fetchRan).toBe(false);

      releaseRepoB();
      await heldB;
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchRan).toBe(true);
    } finally {
      releaseRepoB?.();
      checker.stop();
    }
  });

  it("scopes remote:pull and remote:fetch freshness to the synced worktree rather than marking all remotes fresh", async () => {
    vi.useFakeTimers();
    const db = {
      prepare: (sql: string) => ({
        get: (id: string) => {
          if (sql.includes("automatic_sync_pauses")) return undefined;
          if (sql.includes("FROM worktrees")) {
            return id === "wt-1"
              ? { path: "/repos/multi/wt-1", repoId: "repo-1", branch: "main" }
              : { path: "/repos/multi/wt-2", repoId: "repo-1", branch: "upstream-branch" };
          }
          return { path: "/repos/multi", name: "multi", profileId: "profile-a" };
        }
      })
    } as unknown as DB;
    vi.mocked(checkSelectedRemoteTips).mockResolvedValue(ok("checked"));
    const bus = new CommandBus();
    const { tipChecker: checker } = registerRemoteHandlers(bus, db, {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    }, new WorktreeOperationQueue());
    try {
      // remote:fetch on wt-1 marks wt-1 fresh, NOT wt-2 (which may track another remote).
      expect((await bus.dispatch("remote:fetch", { worktreeId: "wt-1" })).ok).toBe(true);
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "wt-1" })).toEqual(ok({ status: "checked" }));
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(0);
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "wt-2" })).toEqual(ok({ status: "checked" }));
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(1);

      // remote:pull on wt-1 marks wt-1 fresh, NOT wt-2 (advance past wt-2's own cached answer).
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await bus.dispatch("remote:pull", { worktreeId: "wt-1" })).ok).toBe(true);
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "wt-1" })).toEqual(ok({ status: "checked" }));
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(1);
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "wt-2" })).toEqual(ok({ status: "checked" }));
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(2);
    } finally {
      checker.stop();
    }
  });

  it("returns worktree errors directly on remote:checkSelected without burning an MRU slot", async () => {
    vi.useFakeTimers();
    const db = {
      prepare: (sql: string) => ({
        get: (id: string) => {
          if (sql.includes("automatic_sync_pauses")) return undefined;
          if (sql.includes("FROM worktrees")) {
            if (id === "wt-missing") return { path: "/repos/gone", repoId: "repo-gone", branch: "main", missing: 1 };
            if (id === "wt-unknown") return undefined;
            return { path: `/repos/${id}`, repoId: `repo-${id}`, branch: "main" };
          }
          return { path: `/repos/${id}`, name: id, profileId: "profile-a" };
        }
      })
    } as unknown as DB;
    vi.mocked(checkSelectedRemoteTips).mockResolvedValue(ok("checked"));
    const bus = new CommandBus();
    const { tipChecker: checker } = registerRemoteHandlers(bus, db, {
      refreshWorktree: vi.fn(),
      refreshRepoWorktrees: vi.fn()
    }, new WorktreeOperationQueue());
    try {
      for (let i = 1; i <= 5; i += 1) {
        checker.noteUserInteraction(`repo-w${i}`);
        await vi.advanceTimersByTimeAsync(10);
      }
      const missingRes = await bus.dispatch("remote:checkSelected", { worktreeId: "wt-missing" });
      expect(missingRes.ok).toBe(false);
      const unknownRes = await bus.dispatch("remote:checkSelected", { worktreeId: "wt-unknown" });
      expect(unknownRes.ok).toBe(false);
      expect(checkSelectedRemoteTips).not.toHaveBeenCalled();

      // w1 (the oldest of the 5 live repos) must STILL be in the top-5 MRU cap.
      checker.report(1, ["w1"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(vi.mocked(checkSelectedRemoteTips).mock.calls.map(([, path]) => path)).toEqual(["/repos/w1"]);
    } finally {
      checker.stop();
    }
  });

  it("skips CPU-paused repos before queueing in reconcile without starving siblings, uses 1 worktree lookup per visible row, and bumps ref generation on tip fetch", async () => {
    vi.useFakeTimers();
    let worktreeSelects = 0;
    const db = {
      prepare: (sql: string) => ({
        get: (id: string) => {
          if (sql.includes("automatic_sync_pauses")) {
            return id === "repo-paused" ? { paused: 1 } : undefined;
          }
          if (sql.includes("FROM worktrees")) {
            worktreeSelects += 1;
            return { path: `/repos/${id}`, repoId: `repo-${id}`, branch: "main" };
          }
          return { path: `/repos/${id.replace(/^repo-/, "")}`, name: id, profileId: "profile-a" };
        }
      })
    } as unknown as DB;
    vi.mocked(checkSelectedRemoteTips).mockImplementation(async (_git, _path, _branch, _parent, _exclusive, onFetched) => {
      onFetched();
      return ok("checked");
    });
    const coordinator = new AutoFetchCoordinator();
    const bus = new CommandBus();
    const { tipChecker: checker } = registerRemoteHandlers(
      bus,
      db,
      { refreshWorktree: vi.fn(async () => undefined), refreshRepoWorktrees: vi.fn() },
      new WorktreeOperationQueue(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
      undefined,
      coordinator
    );
    try {
      checker.noteUserInteraction("repo-h1");
      await vi.advanceTimersByTimeAsync(10);
      checker.noteUserInteraction("repo-h2");
      await vi.advanceTimersByTimeAsync(10);
      checker.noteUserInteraction("repo-h3");
      await vi.advanceTimersByTimeAsync(10);
      checker.noteUserInteraction("repo-paused");

      worktreeSelects = 0;
      checker.report(1, ["paused", "h1", "h2", "h3"]);
      // describeWorktree reads worktrees once per visible row during reconcile (not 2x-3x).
      expect(worktreeSelects).toBe(4);

      await vi.advanceTimersByTimeAsync(500);
      // All 3 healthy siblings ran (paused repo neither stole budget nor burned a token).
      expect(vi.mocked(checkSelectedRemoteTips).mock.calls.map(([, path]) => path)).toEqual([
        "/repos/h3",
        "/repos/h2",
        "/repos/h1"
      ]);
      // Tip fetch bumped ref generation so sibling profiles sharing the canonical repo refresh.
      const h3Canonical = resolveCanonicalRepoKey("/repos/h3");
      expect(coordinator.needsRepoRefresh(h3Canonical, "repo-h3-sibling")).toBe(true);
      expect(coordinator.needsRepoRefresh(h3Canonical, "repo-h3")).toBe(false);
    } finally {
      checker.stop();
    }
  });

  it("retries a selected check joined to a paused ambient check", async () => {
    vi.useFakeTimers();
    let paused = false;
    const db = { prepare: (sql: string) => ({ get: () => {
      if (sql.includes("automatic_sync_pauses")) return paused ? { paused: 1 } : undefined;
      if (sql.includes("FROM worktrees")) return { path: "/repos/a", repoId: "repo-a", branch: "main" };
      return { path: "/repos/a", name: "a", profileId: "profile-a" };
    } }) } as unknown as DB;
    const operations = new WorktreeOperationQueue();
    let unblock!: () => void;
    const held = operations.runRepository("repo-a", () => new Promise<void>((resolve) => { unblock = resolve; }));
    const fetch = vi.fn(async () => ok("checked" as const));
    vi.mocked(checkSelectedRemoteTips).mockImplementation(async (_git, _path, _branch, _parent, exclusive) => exclusive(fetch));
    const bus = new CommandBus();
    const { tipChecker: checker } = registerRemoteHandlers(bus, db, {
      refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn()
    }, operations);
    try {
      checker.noteUserInteraction("repo-a");
      const ambient = checker.request("wt-a", "visible").result;
      await vi.advanceTimersByTimeAsync(500);
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(1);
      const direct = bus.dispatch("remote:checkSelected", { worktreeId: "wt-a", intent: "selected" });
      paused = true;
      unblock();
      expect(await ambient).toEqual(ok({ status: "superseded" }));
      expect(await direct).toEqual(ok({ status: "checked" }));
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      unblock?.();
      await held;
      checker.stop();
    }
  });

  it("bounds automatic checks in main by queueing, and keeps same-named branches in two profiles separate", async () => {
    const rows = new Map([
      ["wt-a", { path: "/a/main", repoId: "repo-a", branch: "main" }],
      ["wt-b", { path: "/b/main", repoId: "repo-b", branch: "main" }],
      ["wt-c", { path: "/c/main", repoId: "repo-c", branch: "main" }]
    ]);
    const repos = new Map([
      ["repo-a", { path: "/a", name: "a", profileId: "profile-a" }],
      ["repo-b", { path: "/b", name: "b", profileId: "profile-b" }],
      ["repo-c", { path: "/c", name: "c", profileId: "profile-b" }]
    ]);
    const db = {
      prepare: vi.fn((sql: string) => ({
        get: (id: string) => sql.includes("FROM worktrees") ? rows.get(id) : repos.get(id)
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(checkSelectedRemoteTips).mockImplementation(async () => {
      await gate;
      return ok("checked");
    });
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());
    const first = bus.dispatch("remote:checkSelected", { worktreeId: "wt-a" });
    const same = bus.dispatch("remote:checkSelected", { worktreeId: "wt-a" });
    const second = bus.dispatch("remote:checkSelected", { worktreeId: "wt-b" });
    await vi.waitFor(() => expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(2));
    // A third waits for a slot. Answering "unavailable" instead would show
    // "remote unchecked" for a remote nothing is wrong with.
    const third = bus.dispatch("remote:checkSelected", { worktreeId: "wt-c" });
    await Promise.resolve();
    expect(vi.mocked(checkSelectedRemoteTips).mock.calls.map(([, path]) => path))
      .toEqual(["/a/main", "/b/main"]);
    release();
    expect(await first).toEqual(ok({ status: "checked" }));
    expect(await same).toEqual(ok({ status: "checked" }));
    expect(await second).toEqual(ok({ status: "checked" }));
    expect(await third).toEqual(ok({ status: "checked" }));
    // Re-selecting wt-a immediately reuses its fresh confirmed check without re-running SSH.
    expect(await bus.dispatch("remote:checkSelected", { worktreeId: "wt-a" }))
      .toEqual(ok({ status: "checked" }));
    expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(3);
  });

  it("sends visible worktrees of one canonical repo in a single batch and retains its cooldown across branches", async () => {
    vi.useFakeTimers();
    const rows = new Map([
      ["wt-main", { path: "/repo", repoId: "repo-a", branch: "main" }],
      ["wt-topic", { path: "/linked", repoId: "repo-a", branch: "topic" }]
    ]);
    const db = { prepare: (sql: string) => ({
      get: (id: string) => sql.includes("FROM worktrees") ? rows.get(id)
        : { path: "/repo", name: "repo", profileId: "profile-a" }
    }) } as unknown as DB;
    const { tipChecker: checker } = registerRemoteHandlers(new CommandBus(), db, {
      refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn()
    }, new WorktreeOperationQueue());
    try {
      checker.noteUserInteraction("repo-a");
      checker.report(1, ["wt-main", "wt-topic"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(checkRemoteTips).toHaveBeenCalledTimes(1);
      expect(vi.mocked(checkRemoteTips).mock.calls[0]?.[1].map((w) => w.branch)).toEqual(["main", "topic"]);
      rows.get("wt-topic")!.branch = "changed";
      checker.report(1, ["wt-topic"]);
      checker.focus();
      await vi.advanceTimersByTimeAsync(500);
      expect(checkRemoteTips).toHaveBeenCalledTimes(1);
      await checker.request("wt-topic", "selected").result;
      expect(checkRemoteTips).toHaveBeenCalledTimes(2);
      expect(vi.mocked(checkRemoteTips).mock.calls[1]?.[1].map((w) => w.branch)).toEqual(["changed"]);
    } finally { checker.stop(); }
  });

  it("checks without registering an activity, and gives way to a user fetch", async () => {
    const db = {
      prepare: vi.fn((sql: string) => ({
        get: () => sql.includes("FROM worktrees")
          ? { path: "/repos/project", repoId: "repo-1", branch: "main" }
          : { path: "/repos/project", name: "project", profileId: "profile-a" }
      }))
    } as unknown as DB;
    // A remote that never answers: the check's Git blocks until its signal
    // fires, which only a user operation on the repository should cause.
    vi.mocked(checkSelectedRemoteTips).mockImplementation(async (git) => {
      const blocked = await git(["ls-remote", "--heads", "origin"], "/repos/project");
      return blocked.ok ? ok("checked") : blocked;
    });
    vi.mocked(execGit).mockImplementationOnce((_args, _cwd, options) =>
      new Promise((resolve) => {
        options?.signal?.addEventListener("abort", () =>
          resolve(err({ kind: "git", code: "canceled", message: "aborted" }))
        );
      })
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, {
      refreshWorktree: vi.fn(async () => undefined), refreshRepoWorktrees: vi.fn()
    }, new WorktreeOperationQueue());

    const checking = bus.dispatch("remote:checkSelected", { worktreeId: "wt-1" });
    await vi.waitFor(() => expect(execGit).toHaveBeenCalled());
    expect(liveActivities(vi.mocked(emitEvent))).toEqual([]);

    expect((await bus.dispatch("remote:fetch", { worktreeId: "wt-1" })).ok).toBe(true);
    expect(await checking).toEqual(ok({ status: "superseded" }));
    // Nothing was learned, so nothing is cached: the next ask checks again,
    // and the network is not paused for a cancel the user caused.
    vi.mocked(checkSelectedRemoteTips).mockResolvedValue(ok("checked"));
    expect(await bus.dispatch("remote:checkSelected", { worktreeId: "wt-1" }))
      .toEqual(ok({ status: "checked" }));
  });

  it.each(["DNS", "timeout"])("does not pause another profile after optional counterpart %s failures", async (failure) => {
    const actual = await vi.importActual<typeof import("./auto-remote-check")>("./auto-remote-check");
    vi.mocked(checkRemoteTips).mockImplementationOnce(actual.checkRemoteTips).mockImplementationOnce(actual.checkRemoteTips);
    const originalGit = vi.mocked(execGit).getMockImplementation()!;
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const oid = "a".repeat(40);
    vi.mocked(execGit).mockImplementation(async (args, cwd) => {
      if (args[0] === "remote") return ok({ exitCode: 0, stdout: "origin\thttps://example.test/repo (fetch)\n", stderr: "" });
      if (args[0] === "config") return ok({ exitCode: args.includes("--get-all") ? 0 : 1, stdout: args.includes("--get-all") ? "+refs/heads/*:refs/remotes/origin/*\n" : "", stderr: "" });
      if (args[0] === "for-each-ref") return ok({ exitCode: 0, stdout: "refs/heads/topic\0\n", stderr: "" });
      if (args[0] === "rev-parse") return ok({ exitCode: args.includes("@{u}") ? 128 : 0, stdout: args.includes("@{u}") ? "" : oid, stderr: "" });
      if (args[0] === "ls-remote") {
        if (cwd === "/wt-a") {
          if (failure === "timeout") deadline.abort();
          return ok({ exitCode: 128, stdout: "", stderr: "Could not resolve host: example.test" });
        }
        return ok({ exitCode: 0, stdout: `${oid}\trefs/heads/topic\n`, stderr: "" });
      }
      throw new Error(`unexpected Git command: ${args.join(" ")}`);
    });
    const db = { prepare: (sql: string) => ({
      get: (id: string) => sql.includes("FROM worktrees")
        ? { path: `/${id}`, repoId: id === "wt-a" ? "repo-a" : "repo-b", branch: "topic" }
        : { path: `/${id}`, name: id, profileId: id === "repo-a" ? "profile-a" : "profile-b" }
    }) } as unknown as DB;
    const bus = new CommandBus();
    const { tipChecker: checker } = registerRemoteHandlers(bus, db, {
      refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn()
    }, new WorktreeOperationQueue());
    try {
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "wt-a" })).toEqual(ok({ status: "unavailable" }));
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "wt-b" })).toEqual(ok({ status: "checked" }));
      expect(checkRemoteTips).toHaveBeenCalledTimes(2);
    } finally {
      checker.stop();
      vi.mocked(execGit).mockImplementation(originalGit);
      timeout.mockRestore();
    }
  });

  it("backs off quietly across profiles when the network cannot resolve a remote", async () => {
    const db = {
      prepare: vi.fn((sql: string) => ({
        get: (id: string) => sql.includes("FROM worktrees")
          ? { path: `/${id}`, repoId: id === "wt-a" ? "repo-a" : "repo-b", branch: "main" }
          : { path: `/${id}`, name: id, profileId: id === "repo-a" ? "profile-a" : "profile-b" }
      }))
    } as unknown as DB;
    vi.mocked(checkSelectedRemoteTips).mockResolvedValue(
      err({ kind: "git", code: "failed", message: "Could not resolve host" })
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, {
      refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn()
    }, new WorktreeOperationQueue());
    expect(await bus.dispatch("remote:checkSelected", { worktreeId: "wt-a" }))
      .toEqual(ok({ status: "unavailable" }));
    expect(await bus.dispatch("remote:checkSelected", { worktreeId: "wt-b" }))
      .toEqual(ok({ status: "unavailable" }));
    expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(1);
  });

  it("pauses viewport and direct checks across profiles for two minutes, then resumes", async () => {
    vi.useFakeTimers();
    const db = {
      prepare: vi.fn((sql: string) => ({
        get: (id: string) => sql.includes("FROM worktrees")
          ? { path: `/${id}`, repoId: `repo-${id}`, branch: "main" }
          : { path: `/${id}`, name: id, profileId: id.includes("a") ? "profile-a" : "profile-b" }
      }))
    } as unknown as DB;
    vi.mocked(checkSelectedRemoteTips).mockResolvedValueOnce(
      err({ kind: "remote", code: "fetch_failed", message: "Could not resolve host: example.test" })
    );
    const bus = new CommandBus();
    const { tipChecker: checker } = registerRemoteHandlers(bus, db, {
      refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn()
    }, new WorktreeOperationQueue());
    try {
      checker.noteUserInteraction("repo-b");
      checker.noteUserInteraction("repo-c");
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "a" }))
        .toEqual(ok({ status: "unavailable" }));
      checker.report(1, ["b", "c"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "d" }))
        .toEqual(ok({ status: "unavailable" }));
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(119_499);
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "d" }))
        .toEqual(ok({ status: "unavailable" }));
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "d" }))
        .toEqual(ok({ status: "checked" }));
      // After network pause expires, ambient checks resume for interacted repos within token budget.
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      checker.tick();
      await vi.advanceTimersByTimeAsync(500);
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(4);
    } finally {
      checker.stop();
    }
  });

  it("shares timeout backoff and permits a successful explicit fetch to recover early", async () => {
    const db = {
      prepare: vi.fn((sql: string) => ({
        get: (id: string) => sql.includes("FROM worktrees")
          ? { path: `/${id}`, repoId: `repo-${id}`, branch: "main" }
          : { path: `/${id}`, name: id, profileId: id.includes("a") ? "profile-a" : "profile-b" }
      }))
    } as unknown as DB;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort("timeout"));
    vi.mocked(checkSelectedRemoteTips).mockResolvedValueOnce(
      err({ kind: "remote", code: "fetch_failed", message: "Remote tip check failed." })
    );
    const bus = new CommandBus();
    const { tipChecker: checker } = registerRemoteHandlers(bus, db, {
      refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn()
    }, new WorktreeOperationQueue());
    try {
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "a" })).toEqual(ok({ status: "unavailable" }));
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "b" })).toEqual(ok({ status: "unavailable" }));
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(1);
      expect((await bus.dispatch("remote:fetch", { worktreeId: "b" })).ok).toBe(true);
      // Repo b was just fetched, so selecting b skips a redundant SSH probe.
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "b" })).toEqual(ok({ status: "checked" }));
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(1);
      // Repo c proves network backoff recovered early after b's successful fetch.
      expect(await bus.dispatch("remote:checkSelected", { worktreeId: "c" })).toEqual(ok({ status: "checked" }));
      expect(checkSelectedRemoteTips).toHaveBeenCalledTimes(2);
    } finally {
      checker.stop();
      timeout.mockRestore();
    }
  });

  it.each(["worktree", "repo", "all-remotes", "pull"] as const)(
    "refreshes identity after a successful %s fetch, but not a failed fetch",
    async (scope) => {
      const db = {
        prepare: vi.fn(() => ({
          get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
        }))
      } as unknown as DB;
      const refresher = {
        refreshWorktree: vi.fn(async () => undefined),
        refreshRepoWorktrees: vi.fn()
      } satisfies WorktreeRefresher;
      const refreshIdentity = vi.fn();
      const bus = new CommandBus();
      registerRemoteHandlers(
        bus,
        db,
        refresher,
        new WorktreeOperationQueue(),
        undefined,
        refreshIdentity
      );
      const fetch = () => {
        if (scope === "worktree") {
          return bus.dispatch("remote:fetch", { worktreeId: "wt-1" });
        }
        if (scope === "pull") {
          return bus.dispatch("remote:pull", { worktreeId: "wt-1" });
        }
        return bus.dispatch("remote:fetchRepo", {
          repoId: "repo-1",
          ...(scope === "repo" ? { remote: "origin" } : {})
        });
      };

      expect((await fetch()).ok).toBe(true);
      expect(refreshIdentity).toHaveBeenCalledExactlyOnceWith("repo-1");
      refreshIdentity.mockClear();
      const offline = err({ kind: "git" as const, code: "failed", message: "offline" });
      vi.mocked(fetchRemote).mockResolvedValue(offline);
      vi.mocked(fetchAllRemotes).mockResolvedValue(offline);
      vi.mocked(fetchNamedRemote).mockResolvedValue(offline);
      vi.mocked(pullFastForward).mockResolvedValue(offline);
      expect((await fetch()).ok).toBe(false);
      expect(refreshIdentity).not.toHaveBeenCalled();
    }
  );

  it.each(["worktree", "repo", "all"])("repaints tag-only changes after a successful %s fetch", async (scope) => {
    const db = {
      prepare: vi.fn(() => ({ get: vi.fn(() => ({
        path: "/repos/project", repoId: "repo-1", profileId: "profile-1"
      })) }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());
    const fetch = () => scope === "worktree"
      ? bus.dispatch("remote:fetch", { worktreeId: "wt-1" })
      : bus.dispatch("remote:fetchRepo", { repoId: "repo-1", ...(scope === "repo" ? { remote: "origin" } : {}) });

    vi.mocked(logMain).mockClear();
    expect((await fetch()).ok).toBe(true);
    expect(emitEvent).toHaveBeenCalledWith("graph:changed", { repoId: "repo-1" });
    vi.mocked(emitEvent).mockClear();
    const offline = err({ kind: "git" as const, code: "failed", message: "offline" });
    vi.mocked(fetchRemote).mockResolvedValue(offline);
    vi.mocked(fetchNamedRemote).mockResolvedValue(offline);
    vi.mocked(fetchAllRemotes).mockResolvedValue(offline);
    expect((await fetch()).ok).toBe(false);
    const command = scope === "worktree" ? "remote:fetch" : "remote:fetchRepo";
    const events = vi.mocked(logMain).mock.calls
      .map(([, , message]) => String(message))
      .filter(message => message.includes(`manual trigger=${command} `));
    expect(events.map(message => message.split(" ")[1])).toEqual(["started", "finished", "started", "failed"]);
    expect(events.every(message => message.includes("/repos/project"))).toBe(true);
    if (scope === "worktree") {
      await bus.dispatch("remote:fetch", { worktreeId: "wt-1", origin: "reset-to-remote" });
      expect(logMain).toHaveBeenCalledWith("info", "remote",
        expect.stringContaining("trigger=remote:fetch origin=reset-to-remote"));
    } else if (scope === "repo") {
      await bus.dispatch("remote:fetchRepo", { repoId: "repo-1", remote: "origin", origin: "add-fork-parent" });
      expect(logMain).toHaveBeenCalledWith("info", "remote",
        expect.stringContaining("trigger=remote:fetchRepo origin=add-fork-parent"));
    }
    expect(emitEvent).not.toHaveBeenCalledWith("graph:changed", expect.anything());
  });

  it("refuses to fetch a worktree whose directory is gone, without running git", async () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({
          path: "/repos/project/wt/gone",
          repoId: "repo-1",
          missing: 1
        }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const result = await bus.dispatch("remote:fetch", { worktreeId: "wt-gone" });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      kind: "repo",
      code: "worktree_missing"
    });
    expect(result.error.message).toContain("/repos/project/wt/gone");
    expect(fetchRemote).not.toHaveBeenCalled();
    expect(refresher.refreshWorktree).not.toHaveBeenCalled();
  });

  it("logs pull start and every phase immediately with path and elapsed time", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    vi.mocked(pullFastForward).mockImplementationOnce(
      async (_git, _path, onProgress) => {
        onProgress?.("fetch");
        vi.advanceTimersByTime(1_000);
        onProgress?.("prepare");
        vi.advanceTimersByTime(1_000);
        onProgress?.("fast_forward");
        vi.advanceTimersByTime(1_000);
        onProgress?.("reapply");
        vi.advanceTimersByTime(1_000);
        return ok({
          fastForwarded: true,
          stashed: true,
          reappliedWithConflicts: false
        });
      }
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    await expect(
      bus.dispatch("remote:pull", { worktreeId: "worktree-1" })
    ).resolves.toMatchObject({ ok: true });

    const messages = vi.mocked(logMain).mock.calls.map((call) => call[2]);
    expect(messages).toEqual(
      expect.arrayContaining([
        "pull started /repos/project (manual trigger=remote:pull 0.0s)",
        "pull phase fetching /repos/project (0.0s)",
        "pull phase inspecting/preparing local changes /repos/project (1.0s)",
        "pull phase fast-forward/checkout /repos/project (2.0s)",
        "pull phase reapplying local changes /repos/project (3.0s)",
        "pull phase refreshing/finish /repos/project (4.0s)",
        "pull finished /repos/project: fast-forwarded, stashed changes reapplied (manual trigger=remote:pull 4.0s)"
      ])
    );
    expect(vi.getTimerCount()).toBe(0);
    expect(emitEvent).toHaveBeenCalledWith("stash:changed", {
      repoId: "repo-1"
    });
  });

  it("refreshes the stash stack when pull leaves an auto-stash for recovery", async () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    vi.mocked(pullFastForward).mockResolvedValueOnce(
      err({
        kind: "git",
        code: "stash_reapply_failed",
        message: "the auto-stash was kept"
      })
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    await expect(
      bus.dispatch("remote:pull", { worktreeId: "worktree-1" })
    ).resolves.toMatchObject({ ok: false, error: { code: "stash_reapply_failed" } });
    expect(emitEvent).toHaveBeenCalledWith("stash:changed", {
      repoId: "repo-1"
    });
  });

  it("repaints the graph after a pull even when the worktree's own state held still", async () => {
    // The refresher repaints only when this branch's counters moved.
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    vi.mocked(pullFastForward).mockResolvedValueOnce(
      ok({ fastForwarded: false, stashed: false, reappliedWithConflicts: false })
    );
    const bus = new CommandBus();
    const tagCheck = vi.spyOn(tagAutoChecksFor(db), "afterSync");
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    await expect(
      bus.dispatch("remote:pull", { worktreeId: "worktree-1" })
    ).resolves.toMatchObject({ ok: true });
    expect(logMain).toHaveBeenCalledWith(
      "info", "remote", expect.stringContaining("pull finished /repos/project: already up to date")
    );
    expect(tagCheck).not.toHaveBeenCalled();
    expect(emitEvent).toHaveBeenCalledWith("graph:changed", { repoId: "repo-1" });
  });

  it("leaves the network phase before rebuilding the branch index", async () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    let releaseIndex!: () => void;
    const indexer = {
      refreshRepoRemoteBranches: vi.fn(
        () =>
          new Promise((resolve) => {
            releaseIndex = () => resolve(ok(true));
          })
      )
    } as unknown as RepoIndexer;
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue(), indexer);

    const fetch = bus.dispatch("remote:fetch", { worktreeId: "worktree-1" });
    // Git is done; the index rebuild is not. Reporting that as `fetch` makes
    // the card cry "no Git output for 30s" about a transfer that succeeded —
    // silence is only evidence while --progress obliges Git to speak.
    await vi.waitFor(() =>
      expect(liveActivities(vi.mocked(emitEvent))[0]?.phase).toBe("refresh")
    );

    releaseIndex();
    await expect(fetch).resolves.toMatchObject({ ok: true });
  });

  it.each(["fork", "activity"])("tracks origin HEAD until cancellation from %s reaches Git", async (from) => {
    const bus = new CommandBus();
    const db = { prepare: () => ({ get: () => ({ path: "/repos/project" }) }) } as unknown as DB;
    const { readOriginHead } = registerRemoteHandlers(bus, db, {
      refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn()
    }, new WorktreeOperationQueue());
    const controller = new AbortController();
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    vi.mocked(execGit).mockImplementationOnce(async (_args, _cwd, options) => {
      started();
      const signal = options!.signal!;
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      return err(signal.reason as PwrGitError);
    });
    const lookup = readOriginHead({
      id: "repo-1", name: "project", path: "/repos/project", profileId: "p", pinned: false, worktrees: []
    }, controller.signal);
    await running;
    const [live] = liveActivities(vi.mocked(emitEvent));
    expect(live).toMatchObject({ kind: "fetch", phase: "fetch", repoId: "repo-1" });
    expect(execGit).toHaveBeenCalledWith(["ls-remote", "--symref", "origin", "HEAD"],
      "/repos/project", expect.objectContaining({ onActivity: expect.any(Function) }));
    if (from === "fork") controller.abort({ kind: "remote", code: "canceled" });
    else await bus.dispatch("remote:cancelActivity", { operationId: live!.id });
    await expect(lookup).resolves.toMatchObject({ ok: false, error: { code: "canceled" } });
    expect(liveActivities(vi.mocked(emitEvent))).toEqual([]);
  });

  it("stops a running pull when its live activity is canceled", async () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    vi.mocked(pullFastForward).mockImplementationOnce(
      async (_git, _path, onProgress, control) => {
        onProgress?.("fetch");
        await new Promise<void>((resolve) => {
          control?.signal?.addEventListener("abort", () => resolve());
        });
        return err(control?.signal?.reason as PwrGitError);
      }
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const pull = bus.dispatch("remote:pull", { worktreeId: "worktree-1" });
    await vi.waitFor(() =>
      expect(liveActivities(vi.mocked(emitEvent))[0]?.phase).toBe("fetch")
    );
    const operationId = liveActivities(vi.mocked(emitEvent))[0]!.id;

    await expect(
      bus.dispatch("remote:cancelActivity", { operationId })
    ).resolves.toEqual(ok({ canceled: true }));

    // The user chose this, so it reads as an outcome rather than a fault —
    // and it names where the pull was when it stopped.
    await expect(pull).resolves.toMatchObject({
      ok: false,
      error: {
        code: "canceled",
        message: "Pull canceled during fetching after 0s."
      }
    });
    // Retired once Git is gone, so no stale card outlives the operation.
    expect(liveActivities(vi.mocked(emitEvent))).toEqual([]);
    await expect(
      bus.dispatch("remote:cancelActivity", { operationId })
    ).resolves.toEqual(ok({ canceled: false }));
  });

  it("reports the wait behind another repository operation as queued", async () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    let releaseFetch!: () => void;
    vi.mocked(fetchRemote).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFetch = () => resolve(ok(undefined));
        })
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const fetch = bus.dispatch("remote:fetch", { worktreeId: "worktree-1" });
    const pull = bus.dispatch("remote:pull", { worktreeId: "worktree-1" });

    // Time spent behind another operation's lock is not Git being slow, and a
    // spinner that cannot say so is the whole reason this record exists.
    await vi.waitFor(() => {
      const live = liveActivities(vi.mocked(emitEvent));
      expect(live.map((entry) => [entry.kind, entry.phase])).toEqual([
        ["fetch", "fetch"],
        ["pull", "queued"]
      ]);
    });

    releaseFetch();
    await expect(fetch).resolves.toMatchObject({ ok: true });
    await expect(pull).resolves.toMatchObject({ ok: true });
  });

  it("logs stalled warnings and returns a typed phase timeout without timer leaks", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    vi.mocked(pullFastForward).mockImplementationOnce(
      (_git, _path, onProgress, control) =>
        new Promise((resolve) => {
          onProgress?.("fetch");
          control?.signal?.addEventListener(
            "abort",
            () =>
              resolve(err(control.signal?.reason as PwrGitError)),
            { once: true }
          );
        })
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const pull = bus.dispatch("remote:pull", { worktreeId: "worktree-1" });
    await vi.advanceTimersByTimeAsync(PULL_STALL_WARNING_MS);
    expect(logMain).toHaveBeenCalledWith(
      "warn",
      "remote",
      expect.stringContaining(
        "pull still waiting /repos/project during fetching"
      )
    );
    await vi.advanceTimersByTimeAsync(
      PULL_STALL_TIMEOUT_MS - PULL_STALL_WARNING_MS
    );

    await expect(pull).resolves.toMatchObject({
      ok: false,
      error: {
        kind: "remote",
        code: "pull_stalled",
        message: expect.stringContaining("during fetching after 15m 0s")
      }
    });
    expect(logMain).toHaveBeenCalledWith(
      "error",
      "remote",
      expect.stringContaining(
        "pull timeout /repos/project during fetching after 15m 0s"
      )
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds recovery with a fresh watchdog after the primary merge times out", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    vi.mocked(pullFastForward).mockImplementationOnce(
      (_git, _path, onProgress, control) =>
        new Promise((resolve) => {
          onProgress?.("fast_forward");
          control?.signal?.addEventListener(
            "abort",
            () => {
              const recovery = control.startRecovery?.();
              recovery?.signal?.addEventListener(
                "abort",
                () => {
                  recovery.finish?.(false);
                  resolve(err(recovery.signal?.reason as PwrGitError));
                },
                { once: true }
              );
            },
            { once: true }
          );
        })
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const pull = bus.dispatch("remote:pull", { worktreeId: "worktree-1" });
    await vi.advanceTimersByTimeAsync(PULL_STALL_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(PULL_RECOVERY_STALL_TIMEOUT_MS);

    await expect(pull).resolves.toMatchObject({
      ok: false,
      error: {
        kind: "remote",
        code: "pull_stalled",
        message: expect.stringContaining("during rollback/recovery after 5m 0s")
      }
    });
    expect(logMain).toHaveBeenCalledWith(
      "info",
      "remote",
      expect.stringContaining("pull phase rollback/recovery /repos/project")
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops waiting for a hung finishing refresh and returns pull success", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(() => new Promise<void>(() => undefined)),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const pull = bus.dispatch("remote:pull", { worktreeId: "worktree-1" });
    await vi.advanceTimersByTimeAsync(PULL_REFRESH_WAIT_LIMIT_MS);

    await expect(pull).resolves.toMatchObject({ ok: true });
    expect(logMain).toHaveBeenCalledWith(
      "warn",
      "remote",
      expect.stringContaining(
        "pull refresh still running for /repos/project after 2m 0s"
      )
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns immediately with typed auth guidance and sanitized Git detail", async () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    vi.mocked(pullFastForward).mockImplementationOnce(
      async (_git, _path, onProgress) => {
        onProgress?.("fetch");
        return err({
          kind: "git",
          code: "exit_128",
          message:
            "fatal: Authentication failed for 'https://harold:secret@example.com/repo?token=abc123'\nterminal prompts disabled"
        });
      }
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const result = await bus.dispatch("remote:pull", {
      worktreeId: "worktree-1"
    });

    expect(result).toEqual(
      err({
        kind: "remote",
        code: "authentication_required",
        message:
          "Pull needs authentication during fetching after 0s. Set up a credential manager or SSH key, then retry.",
        detail:
          "fatal: Authentication failed for 'https://[redacted]@example.com/repo?token=[redacted]'\nterminal prompts disabled"
      })
    );
    const failureLog = vi
      .mocked(logMain)
      .mock.calls.find((call) => String(call[2]).startsWith("pull failed"));
    expect(failureLog?.[2]).toContain(
      "https://[redacted]@example.com/repo?token=[redacted]"
    );
    expect(failureLog?.[2]).toContain("terminal prompts disabled");
    expect(failureLog?.[2]).not.toContain("secret");
    expect(failureLog?.[2]).not.toContain("abc123");
  });

  it("classifies Git LFS smudge authentication as SSH-recoverable pull auth", async () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    vi.mocked(pullFastForward).mockImplementationOnce(
      async (_git, _path, onProgress) => {
        onProgress?.("fast_forward");
        return err({
          kind: "git",
          code: "exit_128",
          message: [
            "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
            "Error downloading object: screenshot.png: Smudge error: batch response: Git credentials for https://github.com/pwrdrvr/PwrAgent.git not found.",
            "error: external filter 'git-lfs filter-process' failed",
            "fatal: screenshot.png: smudge filter lfs failed"
          ].join("\n")
        });
      }
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    await expect(
      bus.dispatch("remote:pull", { worktreeId: "worktree-1" })
    ).resolves.toEqual(
      err({
        kind: "remote",
        code: "authentication_required",
        message:
          "Pull needs authentication during fast-forward/checkout after 0s. Set up a credential manager or SSH key, then retry.",
        detail: [
          "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
          "Error downloading object: screenshot.png: Smudge error: batch response: Git credentials for https://github.com/pwrdrvr/PwrAgent.git not found.",
          "error: external filter 'git-lfs filter-process' failed",
          "fatal: screenshot.png: smudge filter lfs failed"
        ].join("\n")
      })
    );
  });

  it("tells a Pull whose upstream was deleted why, not to retry", async () => {
    const db = {
      prepare: vi.fn(() => ({ get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" })) }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    const gone = {
      kind: "remote" as const,
      code: "upstream_branch_gone",
      message: "feature no longer exists on origin, so there is nothing to pull.",
      detail: "fatal: couldn't find remote ref refs/heads/feature"
    };
    vi.mocked(pullFastForward).mockImplementationOnce(async () => err(gone));
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());
    await expect(bus.dispatch("remote:pull", { worktreeId: "worktree-1" })).resolves.toEqual(err(gone));
  });

  describe("classifies credential failures the same way for fetch and push", () => {
    const mount = () => {
      const db = {
        prepare: vi.fn(() => ({
          get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
        }))
      } as unknown as DB;
      const refresher = {
        refreshWorktree: vi.fn(async () => undefined),
        refreshRepoWorktrees: vi.fn()
      } satisfies WorktreeRefresher;
      const bus = new CommandBus();
      registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());
      return { bus, refresher };
    };

    it("reads a fetch Git could not authenticate as authentication_required, in Git's words", async () => {
      const { bus, refresher } = mount();
      const message =
        "fatal: could not read Username for 'https://github.com': terminal prompts disabled";
      vi.mocked(fetchRemote).mockResolvedValueOnce(
        err({ kind: "git", code: "exit_128", message })
      );

      const result = await bus.dispatch("remote:fetch", {
        worktreeId: "worktree-1"
      });

      // Pull rewrites its message through `safePullError`; fetch has no such
      // sentence, so the card goes on quoting Git when no dialog takes over.
      expect(result).toMatchObject({
        ok: false,
        error: { kind: "remote", code: "authentication_required", message }
      });
      expect(refresher.refreshWorktree).not.toHaveBeenCalled();
    });

    it("reads Git's stderr from a push's detail, and keeps it there", async () => {
      const { bus } = mount();
      const stderr = [
        "remote: Invalid username or token.",
        "fatal: Authentication failed for 'https://github.com/pwrdrvr/PwrGit.git/'"
      ].join("\n");
      vi.mocked(pushRemote).mockResolvedValueOnce(
        err({
          kind: "remote",
          code: "push_failed",
          // The headline `pushFailureHeadline` picked says nothing about
          // credentials on its own; the evidence is only in `detail`.
          message: "remote: Invalid username or token.",
          detail: stderr
        })
      );

      const result = await bus.dispatch("remote:push", {
        worktreeId: "worktree-1"
      });

      expect(result).toMatchObject({
        ok: false,
        error: {
          kind: "remote",
          code: "authentication_required",
          message: "remote: Invalid username or token.",
          detail: stderr
        }
      });
    });

    it.each(["canceled", "push_denied"])(
      "never turns a push's %s into an authentication failure",
      async (code) => {
        const { bus } = mount();
        const refused = {
          kind: "remote" as const,
          code,
          message: "Stopped.",
          detail:
            "fatal: Authentication failed for 'https://github.com/pwrdrvr/PwrGit.git/'"
        };
        vi.mocked(pushRemote).mockResolvedValueOnce(err(refused));

        await expect(
          bus.dispatch("remote:push", { worktreeId: "worktree-1" })
        ).resolves.toEqual(err(refused));
      }
    );

    it("leaves a fetch that failed for another reason exactly as Git said it", async () => {
      const { bus } = mount();
      const offline = {
        kind: "git" as const,
        code: "exit_128",
        message:
          "fatal: unable to access 'https://github.com/pwrdrvr/PwrGit.git/': Could not resolve host: github.com"
      };
      vi.mocked(fetchRemote).mockResolvedValueOnce(err(offline));

      await expect(
        bus.dispatch("remote:fetch", { worktreeId: "worktree-1" })
      ).resolves.toEqual(err(offline));
    });

    it("asks the push-aware inspect only for a push", async () => {
      const { bus } = mount();

      await bus.dispatch("remote:inspectSshRecovery", {
        worktreeId: "worktree-1",
        operation: "fetch"
      });
      expect(inspectSshRemoteRecovery).toHaveBeenCalledExactlyOnceWith(
        expect.any(Function),
        "/repos/project"
      );
      expect(inspectSshPushRecovery).not.toHaveBeenCalled();

      await bus.dispatch("remote:inspectSshRecovery", {
        worktreeId: "worktree-1",
        operation: "push"
      });
      expect(inspectSshPushRecovery).toHaveBeenCalledExactlyOnceWith(
        expect.any(Function),
        "/repos/project"
      );
      expect(inspectSshRemoteRecovery).toHaveBeenCalledOnce();

      await bus.dispatch("remote:inspectSshRecovery", {
        worktreeId: "worktree-1",
        operation: "push",
        remote: "origin"
      });
      expect(inspectSshPushRecovery).toHaveBeenLastCalledWith(
        expect.any(Function),
        "/repos/project",
        "origin"
      );

      await bus.dispatch("remote:inspectSshRecovery", {
        worktreeId: "worktree-1",
        operation: "fetch",
        remotes: ["origin", "upstream"]
      });
      expect(inspectSshRemotesRecovery).toHaveBeenCalledExactlyOnceWith(
        expect.any(Function),
        "/repos/project",
        ["origin", "upstream"],
        "fetch"
      );
    });

    it("classifies remote:fetchRepo credential failures as authentication_required", async () => {
      const db = {
        prepare: vi.fn((sql: string) => ({
          get: vi.fn(() =>
            sql.includes("FROM repos")
              ? { id: "repo-1", profileId: "p1", name: "project", path: "/repos/project" }
              : { path: "/repos/project", repoId: "repo-1" }
          )
        }))
      } as unknown as DB;
      const refresher = {
        refreshWorktree: vi.fn(async () => undefined),
        refreshRepoWorktrees: vi.fn()
      } satisfies WorktreeRefresher;
      const bus = new CommandBus();
      registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());
      vi.mocked(fetchNamedRemote).mockResolvedValueOnce(
        err({
          kind: "git",
          code: "exit_128",
          message:
            "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
        })
      );

      const res = await bus.dispatch("remote:fetchRepo", {
        repoId: "repo-1",
        remote: "origin"
      });
      expect(res).toMatchObject({
        ok: false,
        error: { kind: "remote", code: "authentication_required" }
      });
    });
  });

  it("streams pull phases and waits for the finishing refresh", async () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    let finishRefresh: (() => void) | undefined;
    const refreshWorktree = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRefresh = resolve;
        })
    );
    const refresher = {
      refreshWorktree,
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    vi.mocked(pullFastForward).mockImplementationOnce(
      async (_git, _path, onProgress) => {
        onProgress?.("fetch");
        onProgress?.("prepare");
        onProgress?.("fast_forward");
        onProgress?.("reapply");
        return ok({
          fastForwarded: true,
          stashed: true,
          reappliedWithConflicts: false
        });
      }
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const pull = bus.dispatch("remote:pull", { worktreeId: "worktree-1" });
    await vi.waitFor(() => expect(refreshWorktree).toHaveBeenCalledOnce());

    // Phases reach the renderer as live activity, not as a separate channel:
    // the queued wait, the phase, and the Git output are one record.
    expect(phasesFrom(vi.mocked(emitEvent), "worktree-1")).toEqual([
      "queued",
      "fetch",
      "prepare",
      "fast_forward",
      "reapply",
      "refresh"
    ]);

    let settled = false;
    void pull.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    finishRefresh?.();
    await expect(pull).resolves.toEqual(
      ok({
        fastForwarded: true,
        stashed: true,
        reappliedWithConflicts: false
      })
    );
  });

  it("preserves a successful pull when the finishing refresh fails", async () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refreshFailure = new Error("database unavailable");
    const refresher = {
      refreshWorktree: vi.fn(async () => Promise.reject(refreshFailure)),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    await expect(
      bus.dispatch("remote:pull", { worktreeId: "worktree-1" })
    ).resolves.toEqual(
      ok({
        fastForwarded: true,
        stashed: false,
        reappliedWithConflicts: false
      })
    );
    expect(refresher.refreshWorktree).toHaveBeenCalledExactlyOnceWith(
      "worktree-1"
    );
    expect(logMain).toHaveBeenCalledWith(
      "warn",
      "remote",
      "pull refresh failed /repos/project during refreshing/finish after 0.0s: database unavailable"
    );
  });

  it.each(["the recovery entry is missing", "the recovery marker appears more than once"])("preserves actionable Pull ownership guidance when %s", async (reason) => {
    const db = { prepare: vi.fn(() => ({ get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" })) })) } as unknown as DB;
    const name = "pwrgit: auto-stash before pull [1068b16d-af82-47a9-85bc-a37a73ac310b]";
    const error = { kind: "remote" as const, code: "pull_stash_ownership", message: `PwrGit cannot identify Pull's saved changes because ${reason}. No stash was applied or removed. Check Stashes for "${name}" before retrying.` };
    vi.mocked(pullFastForward).mockResolvedValueOnce(err(error));
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() }, new WorktreeOperationQueue());
    expect(await bus.dispatch("remote:pull", { worktreeId: "worktree-1" })).toEqual(err(error));
  });

  it("logs the retained recovery copy on a successful Pull", async () => {
    const db = { prepare: vi.fn(() => ({ get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" })) })) } as unknown as DB;
    const outcome = { fastForwarded: true, stashed: true, reappliedWithConflicts: false, recoveryStash: "a".repeat(40) };
    vi.mocked(pullFastForward).mockResolvedValueOnce(ok(outcome));
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() }, new WorktreeOperationQueue());
    expect(await bus.dispatch("remote:pull", { worktreeId: "worktree-1" })).toEqual(ok(outcome));
    expect(logMain).toHaveBeenCalledWith("info", "remote", expect.stringContaining("recovery stash kept in Stashes"));
  });

  it("refreshes repo worktree state after repo-scoped ref operations", async () => {
    const db = {
      prepare: vi.fn(() => ({ get: vi.fn(() => ({ path: "/repos/project" })) }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const fetched = await bus.dispatch("remote:fetchRepo", {
      repoId: "repo-1",
      remote: "origin"
    });
    expect(fetched.ok).toBe(true);
    expect(refresher.refreshRepoWorktrees).toHaveBeenLastCalledWith("repo-1");

    const planned = await bus.dispatch("remote:planPushRefs", {
      repoId: "repo-1",
      sourceRef: "refs/heads/main",
      destinations: [{ remote: "origin", branch: "main" }]
    });
    expect(planned.ok).toBe(true);
    expect(refresher.refreshRepoWorktrees).toHaveBeenCalledTimes(2);

    const pushed = await bus.dispatch("remote:pushRefs", {
      repoId: "repo-1",
      plans: []
    });
    expect(pushed.ok).toBe(true);
    expect(refresher.refreshRepoWorktrees).toHaveBeenCalledTimes(3);
  });

  // The sidebar's push review is two network commands — the plan fetches
  // EVERY destination remote before it can compare anything — and neither was
  // registered, so the dialog's only signal was a button reading "Pushing…".
  // An SSH agent that accepts a connection and never answers wedges them the
  // way it wedges a fetch, and a caption carries no elapsed, no Git output, no
  // Logs and no way to stop.
  it.each([
    {
      what: "plan",
      command: "remote:planPushRefs" as const,
      request: {
        repoId: "repo-1",
        sourceRef: "refs/heads/main",
        destinations: [{ remote: "origin", branch: "main" }]
      },
      kind: "fetch",
      phase: "fetch",
      hold: planPushRefs
    },
    {
      what: "push",
      command: "remote:pushRefs" as const,
      request: { repoId: "repo-1", plans: [] },
      kind: "push",
      phase: "push",
      hold: pushPlannedRefs
    }
  ])("registers a cancellable activity for the $what half of a push review", async ({
    command,
    request,
    kind,
    phase,
    hold
  }) => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({
          path: "/repos/project",
          name: "project",
          profileId: "profile-1"
        }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    let release!: () => void;
    vi.mocked(hold).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(ok([]) as never);
        }) as never
    );
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const running = bus.dispatch(command, request as never);
    await vi.waitFor(() =>
      expect(liveActivities(vi.mocked(emitEvent))[0]?.phase).toBe(phase)
    );
    const live = liveActivities(vi.mocked(emitEvent))[0]!;
    expect(live.kind).toBe(kind);
    // Repo-scoped: no checkout owns a push aimed at named remotes, and it is
    // `worktreeId: null` that keeps the elsewhere-toast carrying it once the
    // dialog is closed.
    expect(live.worktreeId).toBeNull();

    await expect(
      bus.dispatch("remote:cancelActivity", { operationId: live.id })
    ).resolves.toEqual(ok({ canceled: true }));

    release();
    await expect(running).resolves.toMatchObject({ ok: true });
    // Retired with the operation, so no stale card outlives it.
    expect(liveActivities(vi.mocked(emitEvent))).toEqual([]);
  });

  it("serializes worktree and repo fetches that update the same repository refs", async () => {
    let finishWorktreeFetch!: () => void;
    const worktreeFetch = new Promise<void>((resolve) => {
      finishWorktreeFetch = resolve;
    });
    // Started, not dispatched: a plain fetch first asks whether the checkout
    // is a fork, so the worktree fetch begins a few ticks after its dispatch.
    let signalWorktreeStarted!: () => void;
    const worktreeStarted = new Promise<void>((resolve) => {
      signalWorktreeStarted = resolve;
    });
    const started: string[] = [];
    vi.mocked(fetchRemote).mockImplementationOnce(async () => {
      started.push("worktree");
      signalWorktreeStarted();
      await worktreeFetch;
      return ok(undefined);
    });
    vi.mocked(fetchNamedRemote).mockImplementationOnce(async () => {
      started.push("repo");
      return ok(undefined);
    });
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const fromWorktree = bus.dispatch("remote:fetch", {
      worktreeId: "worktree-1"
    });
    const fromRepo = bus.dispatch("remote:fetchRepo", {
      repoId: "repo-1",
      remote: "origin"
    });

    await worktreeStarted;
    expect(started).toEqual(["worktree"]);

    finishWorktreeFetch();
    await expect(Promise.all([fromWorktree, fromRepo])).resolves.toEqual([
      ok({ remotes: [] }),
      ok(null)
    ]);
    expect(started).toEqual(["worktree", "repo"]);
  });

  it("keeps remote-branch replacement inside the repository fetch lock", async () => {
    let finishFirstRefresh!: () => void;
    const firstRefresh = new Promise<void>((resolve) => {
      finishFirstRefresh = resolve;
    });
    let signalFirstRefresh!: () => void;
    const firstRefreshStarted = new Promise<void>((resolve) => {
      signalFirstRefresh = resolve;
    });
    const started: string[] = [];
    vi.mocked(fetchRemote).mockImplementationOnce(async () => {
      started.push("worktree-fetch");
      return ok(undefined);
    });
    vi.mocked(fetchNamedRemote).mockImplementationOnce(async () => {
      started.push("repo-fetch");
      return ok(undefined);
    });
    let refreshCount = 0;
    const indexer = {
      refreshRepoRemoteBranches: vi.fn(async () => {
        refreshCount += 1;
        started.push(`refresh-${refreshCount}`);
        if (refreshCount === 1) {
          signalFirstRefresh();
          await firstRefresh;
        }
        return ok(undefined);
      })
    } as unknown as RepoIndexer;
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    const bus = new CommandBus();
    registerRemoteHandlers(
      bus,
      db,
      refresher,
      new WorktreeOperationQueue(),
      indexer
    );

    const fromWorktree = bus.dispatch("remote:fetch", {
      worktreeId: "worktree-1"
    });
    const fromRepo = bus.dispatch("remote:fetchRepo", {
      repoId: "repo-1",
      remote: "origin"
    });

    await firstRefreshStarted;
    expect(started).toEqual(["worktree-fetch", "refresh-1"]);

    finishFirstRefresh();
    await expect(Promise.all([fromWorktree, fromRepo])).resolves.toEqual([
      ok({ remotes: [] }),
      ok(null)
    ]);
    expect(started).toEqual([
      "worktree-fetch",
      "refresh-1",
      "repo-fetch",
      "refresh-2"
    ]);
  });

  it("refreshes remote-branch search after fetching repository refs", async () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", profile_id: "profile-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    const indexer = {
      refreshRepoRemoteBranches: vi.fn(async () => ok(undefined))
    } as unknown as RepoIndexer;
    const bus = new CommandBus();
    registerRemoteHandlers(
      bus,
      db,
      refresher,
      new WorktreeOperationQueue(),
      indexer
    );

    await expect(
      bus.dispatch("remote:fetchRepo", { repoId: "repo-1", remote: "origin" })
    ).resolves.toMatchObject({ ok: true });

    expect(indexer.refreshRepoRemoteBranches).toHaveBeenCalledExactlyOnceWith(
      "repo-1"
    );
    // A new remote branch moves no checkout's state, so this event is the
    // only thing that reloads the sidebar's Branches and Remotes for it.
    expect(emitEvent).toHaveBeenCalledWith("repo:changed", {
      profileId: "profile-1",
      repoIds: ["repo-1"]
    });

    vi.mocked(indexer.refreshRepoRemoteBranches).mockClear();
    await expect(
      bus.dispatch("remote:planPushRefs", {
        repoId: "repo-1",
        sourceRef: "refs/heads/main",
        destinations: [{ remote: "origin", branch: "main" }]
      })
    ).resolves.toMatchObject({ ok: true });
    expect(indexer.refreshRepoRemoteBranches).toHaveBeenCalledExactlyOnceWith(
      "repo-1"
    );
  });

  it("inspects without refreshing and refreshes every repo worktree once after reset", async () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const snapshot = {
      branch: "main",
      head: "1".repeat(40),
      remoteRef: "refs/remotes/upstream/release",
      remoteHead: "2".repeat(40)
    };
    const inspected = await bus.dispatch("remote:inspectReset", {
      worktreeId: "worktree-1",
      remoteRef: snapshot.remoteRef
    });
    expect(inspected.ok).toBe(true);
    expect(inspectRemoteReset).toHaveBeenCalledWith(
      expect.any(Function),
      "/repos/project",
      snapshot.remoteRef
    );
    expect(refresher.refreshWorktree).not.toHaveBeenCalled();
    expect(refresher.refreshRepoWorktrees).not.toHaveBeenCalled();

    const reset = await bus.dispatch("remote:resetToRemote", {
      worktreeId: "worktree-1",
      mode: "hard",
      ...snapshot
    });
    expect(reset.ok).toBe(true);
    expect(resetToRemote).toHaveBeenCalledWith(
      expect.any(Function),
      "/repos/project",
      expect.objectContaining({ mode: "hard", ...snapshot }),
      "hard"
    );
    expect(refresher.refreshWorktree).not.toHaveBeenCalled();
    expect(refresher.refreshRepoWorktrees).toHaveBeenCalledOnce();
    expect(refresher.refreshRepoWorktrees).toHaveBeenCalledWith("repo-1");

    vi.mocked(resetToRemote).mockResolvedValueOnce(
      err({
        kind: "remote",
        code: "reset_failed",
        message: "reset stopped after changing checkout state"
      })
    );
    refresher.refreshRepoWorktrees.mockClear();
    const failed = await bus.dispatch("remote:resetToRemote", {
      worktreeId: "worktree-1",
      mode: "hard",
      ...snapshot
    });
    expect(failed.ok).toBe(false);
    expect(refresher.refreshWorktree).not.toHaveBeenCalled();
    expect(refresher.refreshRepoWorktrees).toHaveBeenCalledOnce();
    expect(refresher.refreshRepoWorktrees).toHaveBeenCalledWith("repo-1");
  });

  describe("fork-aware reset", () => {
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({
          path: "/repos/project",
          repoId: "repo-1",
          branch: "main"
        }))
      }))
    } as unknown as DB;
    const refresher = () =>
      ({
        refreshWorktree: vi.fn(async () => undefined),
        refreshRepoWorktrees: vi.fn()
      }) satisfies WorktreeRefresher;

    beforeEach(() => {
      vi.mocked(resolveResetTargets).mockResolvedValue(
        ok({
          branch: "main",
          head: "1".repeat(40),
          upstream: null,
          defaultBranch: null,
          forkSource: null,
          branchCount: 0,
          lastFetchedAt: null,
          lastFetchedRemotes: []
        })
      );
    });

    // The stored row, never a forge call: the dialog opens on what is known.
    it("ranks targets with the stored fork parent, and without one when unknown", async () => {
      const readIdentity = vi.fn((repoId: string) =>
        repoId === "repo-1"
          ? {
              host: "github" as const,
              hostname: "github.com",
              owner: "me",
              name: "widget",
              nameWithOwner: "me/widget",
              visibility: "public" as const,
              parent: {
                nameWithOwner: "acme/widget",
                url: "https://github.com/acme/widget"
              }
            }
          : undefined
      );
      const bus = new CommandBus();
      registerRemoteHandlers(
        bus,
        db,
        refresher(),
        new WorktreeOperationQueue(),
        undefined,
        undefined,
        readIdentity
      );

      expect(
        (await bus.dispatch("remote:resetTargets", { worktreeId: "wt-1" })).ok
      ).toBe(true);
      expect(readIdentity).toHaveBeenCalledWith("repo-1");
      expect(resolveResetTargets).toHaveBeenCalledWith(
        expect.any(Function),
        "/repos/project",
        { hostname: "github.com", nameWithOwner: "acme/widget" }
      );

      const plain = new CommandBus();
      registerRemoteHandlers(plain, db, refresher(), new WorktreeOperationQueue());
      await plain.dispatch("remote:resetTargets", { worktreeId: "wt-1" });
      expect(resolveResetTargets).toHaveBeenLastCalledWith(
        expect.any(Function),
        "/repos/project",
        null
      );
    });

    // A bare fetch asks only the branch's own remote, which is how a reset
    // landed on a fork source nineteen minutes out of date.
    it("fetches exactly the remotes the dialog names", async () => {
      const bus = new CommandBus();
      const refreshes = refresher();
      registerRemoteHandlers(bus, db, refreshes, new WorktreeOperationQueue());

      const fetched = await bus.dispatch("remote:fetch", {
        worktreeId: "wt-1",
        remotes: ["upstream", "origin"]
      });
      expect(fetched.ok).toBe(true);
      expect(fetchNamedRemotes).toHaveBeenCalledWith(
        expect.any(Function),
        "/repos/project",
        ["upstream", "origin"],
        true
      );
      expect(fetchRemote).not.toHaveBeenCalled();
      expect(refreshes.refreshWorktree).toHaveBeenCalledWith("wt-1");
    });

    it("pushes the reviewed object with its lease, and refreshes the repository", async () => {
      const bus = new CommandBus();
      const refreshes = refresher();
      registerRemoteHandlers(bus, db, refreshes, new WorktreeOperationQueue());
      const request = {
        worktreeId: "wt-1",
        remote: "origin",
        branch: "main",
        head: "2".repeat(40),
        expectedHead: "1".repeat(40)
      };

      expect((await bus.dispatch("remote:pushBranchWithLease", request)).ok).toBe(
        true
      );
      expect(pushBranchWithLease).toHaveBeenCalledWith(
        expect.any(Function),
        "/repos/project",
        request
      );
      expect(refreshes.refreshRepoWorktrees).toHaveBeenCalledWith("repo-1");

      vi.mocked(pushBranchWithLease).mockResolvedValueOnce(
        err({
          kind: "remote",
          code: "push_lease_stale",
          message: "origin/main moved after the review, so the lease stopped the push."
        })
      );
      const refused = await bus.dispatch("remote:pushBranchWithLease", request);
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      // The renderer words its toast on this code; it must survive the
      // auth-failure classifier untouched.
      expect(refused.error.code).toBe("push_lease_stale");
    });

    describe("fork sync", () => {
      const reviewedFork = "1".repeat(40);
      const sourceTip = "3".repeat(40);
      /** `main` tracks `origin/main`, identical to it, and upstream is two ahead. */
      const behindSource = (
        counts: { overwrites: number; adds: number } | null = {
          overwrites: 0,
          adds: 2
        }
      ): ForkStatus => {
        const pushBack = counts === null ? null : {
          remote: "origin",
          branch: "main",
          ref: "refs/remotes/origin/main",
          head: reviewedFork,
          ...counts
        };
        return {
          branch: "main",
          head: reviewedFork,
          source: {
            ref: "refs/remotes/upstream/main",
            label: "upstream/main",
            remote: "upstream",
            head: sourceTip,
            ahead: 0,
            behind: 2,
            pushBack,
            syncTargets: [{ remote: "origin", branch: "main", tracked: true, enabled: true, pushBack }]
          },
          tracked: {
            ref: "refs/remotes/origin/main",
            label: "origin/main",
            remote: "origin",
            head: reviewedFork,
            ahead: 0,
            behind: 0
          },
          drift: null
        };
      };

      beforeEach(() => {
        vi.mocked(pullFastForward).mockResolvedValue(ok({
          fastForwarded: true,
          sourceHead: sourceTip,
          stashed: false,
          reappliedWithConflicts: false
        }));
      });

      const request = {
        worktreeId: "wt-1",
        branch: "main",
        sourceRef: "refs/remotes/upstream/main",
        push: true
      };

      it("asks the fork's source too on a plain Fetch, and repaints the graph", async () => {
        vi.mocked(forkFetchRemotes).mockResolvedValueOnce(["origin", "upstream"]);
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

        expect((await bus.dispatch("remote:fetch", { worktreeId: "wt-1" })).ok).toBe(
          true
        );
        expect(fetchNamedRemotes).toHaveBeenCalledWith(
          expect.any(Function),
          "/repos/project",
          ["origin", "upstream"],
          true
        );
        expect(fetchRemote).not.toHaveBeenCalled();
        // Only the source's tips moved, which no worktree refresh repaints.
        expect(emitEvent).toHaveBeenCalledWith("graph:changed", { repoId: "repo-1" });

        vi.mocked(emitEvent).mockClear();
        await bus.dispatch("remote:fetch", { worktreeId: "wt-1" });
        expect(fetchRemote).toHaveBeenCalled();
        // A normal fetch can move only tags, which also changes no counters.
        expect(emitEvent).toHaveBeenCalledWith("graph:changed", { repoId: "repo-1" });
      });

      it("runs one fork read per checkout, and one more for whoever asked meanwhile", async () => {
        const reads: Array<(status: ForkStatus | null) => void> = [];
        vi.mocked(resolveForkStatus).mockImplementation(
          () =>
            new Promise((resolve) => {
              reads.push((status) => resolve(ok(status)));
            })
        );
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());
        const ask = () => bus.dispatch("remote:forkStatus", { worktreeId: "wt-1" });

        const first = ask();
        const second = ask();
        const third = ask();
        await vi.waitFor(() => expect(reads).toHaveLength(1));
        reads[0]?.(null);
        expect(await first).toEqual(ok(null));
        // The two that asked during the first read share the one after it,
        // which sees whatever changed since the first began.
        await vi.waitFor(() => expect(reads).toHaveLength(2));
        reads[1]?.(behindSource());
        expect(await second).toEqual(ok(behindSource()));
        expect(await third).toEqual(ok(behindSource()));
        expect(resolveForkStatus).toHaveBeenCalledTimes(2);

        // Idle again: the next ask starts a read of its own.
        const fourth = ask();
        await vi.waitFor(() => expect(reads).toHaveLength(3));
        reads[2]?.(null);
        expect(await fourth).toEqual(ok(null));
      });

      it("fast-forwards to the source, then pushes the same tip to the fork", async () => {
        vi.mocked(resolveForkStatus).mockResolvedValue(ok(behindSource()));
        vi.mocked(execGit).mockResolvedValueOnce(ok({ exitCode: 0, stdout: "", stderr: "" }));
        vi.mocked(commitsSince).mockResolvedValueOnce(2);
        const bus = new CommandBus();
        const refreshes = refresher();
        registerRemoteHandlers(bus, db, refreshes, new WorktreeOperationQueue());

        const synced = await bus.dispatch("remote:syncFork", request);
        expect(synced).toEqual({
          ok: true,
          value: {
            source: "upstream/main",
            arrived: 2,
            stashed: false,
            reappliedWithConflicts: false,
            push: { outcome: "pushed", remote: "origin", branch: "main" }
          }
        });
        expect(pullFastForward).toHaveBeenCalledWith(
          expect.any(Function),
          "/repos/project",
          expect.any(Function),
          expect.any(Object),
          {
            kind: "ref",
            ref: "refs/remotes/upstream/main",
            label: "upstream/main",
            remotes: ["origin", "upstream"],
            branch: "main"
          }
        );
        expect(commitsSince).toHaveBeenCalledWith(
          expect.any(Function),
          "/repos/project",
          reviewedFork,
          sourceTip
        );
        expect(pushBranchWithLease).toHaveBeenCalledWith(
          expect.any(Function),
          "/repos/project",
          {
            remote: "origin",
            branch: "main",
            head: sourceTip,
            expectedHead: reviewedFork
          }
        );
        expect(refreshes.refreshRepoWorktrees).toHaveBeenCalledWith("repo-1");
      });

      it("leaves both fork branches untouched if the source advances again after Pull", async () => {
        const latest = behindSource();
        latest.source!.head = "4".repeat(40);
        vi.mocked(resolveForkStatus)
          .mockResolvedValueOnce(ok(behindSource()))
          .mockResolvedValue(ok(latest));
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

        const synced = await bus.dispatch("remote:syncFork", request);
        expect(synced.ok).toBe(true);
        expect(pushBranchWithLease).not.toHaveBeenCalled();
        expect(commitsSince).toHaveBeenCalledWith(expect.any(Function), "/repos/project", reviewedFork, sourceTip);
      });

      it("refuses a checkout that has moved since the chip was drawn", async () => {
        vi.mocked(resolveForkStatus).mockResolvedValueOnce(ok(behindSource()));
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

        const refused = await bus.dispatch("remote:syncFork", {
          ...request,
          branch: "release"
        });
        expect(refused.ok).toBe(false);
        if (refused.ok) return;
        expect(refused.error.code).toBe("fork_sync_stale");
        expect(pullFastForward).not.toHaveBeenCalled();
      });

      it("carries Pull's retained recovery identity through fork sync even without push tracking", async () => {
        const recoveryStash = "a".repeat(40);
        vi.mocked(pullFastForward).mockResolvedValueOnce(ok({
          fastForwarded: true, sourceHead: sourceTip, stashed: true,
          reappliedWithConflicts: false, recoveryStash
        }));
        vi.mocked(resolveForkStatus)
          .mockResolvedValueOnce(ok(behindSource()))
          .mockResolvedValueOnce(ok({ ...behindSource(), tracked: null }));
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());
        expect(await bus.dispatch("remote:syncFork", request)).toMatchObject({
          ok: true, value: { stashed: true, reappliedWithConflicts: false, recoveryStash, push: { outcome: "no_tracking" } }
        });
        expect(pushBranchWithLease).not.toHaveBeenCalled();
      });

      it("never forces the fork: a diverged one is reported, not pushed", async () => {
        vi.mocked(resolveForkStatus)
          .mockResolvedValueOnce(ok(behindSource()))
          .mockResolvedValue(ok(behindSource({ overwrites: 1, adds: 2 })));
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

        const synced = await bus.dispatch("remote:syncFork", request);
        expect(synced.ok && synced.value.push).toEqual({
          outcome: "diverged",
          remote: "origin",
          branch: "main",
          overwrites: 1
        });
        expect(pushBranchWithLease).not.toHaveBeenCalled();
      });

      it("keeps the fast-forward when the push after it fails", async () => {
        vi.mocked(resolveForkStatus).mockResolvedValue(ok(behindSource()));
        vi.mocked(execGit).mockResolvedValueOnce(ok({ exitCode: 0, stdout: "", stderr: "" }));
        vi.mocked(pushBranchWithLease).mockResolvedValueOnce(
          err({
            kind: "remote",
            code: "push_denied",
            message: "Permission to me/widget.git denied."
          })
        );
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

        const synced = await bus.dispatch("remote:syncFork", request);
        expect(synced.ok && synced.value.push).toEqual({
          outcome: "failed",
          remote: "origin",
          branch: "main",
          message: "Permission to me/widget.git denied."
        });
      });

      it("tags a failed follow-up push with authentication_required for SSH recovery", async () => {
        vi.mocked(resolveForkStatus).mockResolvedValue(ok(behindSource()));
        vi.mocked(execGit).mockResolvedValueOnce(ok({ exitCode: 0, stdout: "", stderr: "" }));
        vi.mocked(pushBranchWithLease).mockResolvedValueOnce(
          err({
            kind: "remote",
            code: "push_failed",
            message:
              "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
          })
        );
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

        const synced = await bus.dispatch("remote:syncFork", request);
        expect(synced.ok && synced.value.push).toEqual({
          outcome: "failed",
          remote: "origin",
          branch: "main",
          code: "authentication_required",
          message:
            "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
        });
      });

      it("keeps the conflict resolution instructions when Sync Fork stops before auto-stash", async () => {
        vi.mocked(resolveForkStatus).mockResolvedValueOnce(ok(behindSource()));
        const error = {
          kind: "remote" as const,
          code: "unmerged_index",
          message: "Resolve the conflicts in Changes and stage the files. If Pull left them, choose Check pull stash."
        };
        vi.mocked(pullFastForward).mockResolvedValueOnce(err(error));
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

        expect(await bus.dispatch("remote:syncFork", request)).toMatchObject(err(error));
        expect(pushBranchWithLease).not.toHaveBeenCalled();
      });

      it("hands back a branch with commits of its own as Pull's refusal", async () => {
        vi.mocked(resolveForkStatus).mockResolvedValueOnce(ok(behindSource()));
        vi.mocked(pullFastForward).mockResolvedValueOnce(
          err({
            kind: "remote",
            code: "not_fast_forward",
            message: "This branch has commits upstream/main doesn't, so it can't fast-forward to it."
          })
        );
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

        const refused = await bus.dispatch("remote:syncFork", request);
        expect(refused.ok).toBe(false);
        if (refused.ok) return;
        // The header opens the divergence dialog, aimed at the source, on
        // exactly this code.
        expect(refused.error.code).toBe("not_fast_forward");
        expect(pushBranchWithLease).not.toHaveBeenCalled();
      });

      it("leaves the fork where it is when Pull's choice is the source alone", async () => {
        vi.mocked(resolveForkStatus)
          .mockResolvedValueOnce(ok(behindSource()))
          .mockResolvedValueOnce(ok(behindSource()));
        vi.mocked(commitsSince).mockResolvedValueOnce(2);
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

        const pulled = await bus.dispatch("remote:syncFork", {
          ...request,
          push: false
        });
        expect(pulled.ok && pulled.value).toMatchObject({
          arrived: 2,
          push: { outcome: "skipped", remote: "origin", branch: "main" }
        });
        expect(pullFastForward).toHaveBeenCalled();
        expect(pushBranchWithLease).not.toHaveBeenCalled();
      });

      it("refuses a branch the source does not carry", async () => {
        vi.mocked(resolveForkStatus).mockResolvedValueOnce(
          ok({ ...behindSource(), source: null })
        );
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

        const refused = await bus.dispatch("remote:syncFork", request);
        expect(refused.ok).toBe(false);
        if (refused.ok) return;
        expect(refused.error.code).toBe("fork_sync_stale");
        expect(pullFastForward).not.toHaveBeenCalled();
      });

      it("compares against the source when asked, not the tracked branch", async () => {
        vi.mocked(inspectRemoteDivergence).mockResolvedValueOnce(
          err({ kind: "remote", code: "no_upstream", message: "unused" })
        );
        const bus = new CommandBus();
        registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

        await bus.dispatch("remote:inspectDivergence", {
          worktreeId: "wt-1",
          ref: "refs/remotes/upstream/main"
        });
        expect(inspectRemoteDivergence).toHaveBeenCalledWith(
          expect.any(Function),
          "/repos/project",
          "refs/remotes/upstream/main"
        );
      });

      describe("rebasing onto the source", () => {
        const rebasedTip = "4".repeat(40);
        const rebase = {
          worktreeId: "wt-1",
          branch: "main",
          head: reviewedFork,
          upstreamHead: sourceTip,
          ref: "refs/remotes/upstream/main",
          pushTo: { remote: "origin", branch: "main", expectedHead: reviewedFork }
        };

        it("pushes the rebased branch to the fork, leased on the reviewed tip", async () => {
          vi.mocked(headCommit).mockResolvedValueOnce(rebasedTip);
          const bus = new CommandBus();
          registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

          const rebased = await bus.dispatch("remote:rebaseOntoUpstream", rebase);
          expect(rebased).toEqual({
            ok: true,
            value: { push: { outcome: "pushed", remote: "origin", branch: "main" } }
          });
          expect(rebaseOntoUpstream).toHaveBeenCalledWith(
            expect.any(Function),
            "/repos/project",
            rebase,
            "refs/remotes/upstream/main"
          );
          expect(pushBranchWithLease).toHaveBeenCalledWith(
            expect.any(Function),
            "/repos/project",
            {
              remote: "origin",
              branch: "main",
              head: rebasedTip,
              expectedHead: reviewedFork
            }
          );
        });

        it("keeps the rebase when the fork refuses the push", async () => {
          vi.mocked(headCommit).mockResolvedValueOnce(rebasedTip);
          vi.mocked(pushBranchWithLease).mockResolvedValueOnce(
            err({
              kind: "remote",
              code: "push_lease_stale",
              message: "origin/main moved after the review, so the lease stopped the push."
            })
          );
          const bus = new CommandBus();
          registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

          const rebased = await bus.dispatch("remote:rebaseOntoUpstream", rebase);
          expect(rebased.ok && rebased.value.push).toEqual({
            outcome: "failed",
            remote: "origin",
            branch: "main",
            message: "origin/main moved after the review, so the lease stopped the push."
          });
        });

        it("tags an unauthenticated rebase follow-up push with authentication_required", async () => {
          vi.mocked(headCommit).mockResolvedValueOnce(rebasedTip);
          vi.mocked(pushBranchWithLease).mockResolvedValueOnce(
            err({
              kind: "remote",
              code: "push_failed",
              message:
                "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
            })
          );
          const bus = new CommandBus();
          registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());

          const rebased = await bus.dispatch("remote:rebaseOntoUpstream", rebase);
          expect(rebased.ok && rebased.value.push).toEqual({
            outcome: "failed",
            remote: "origin",
            branch: "main",
            code: "authentication_required",
            message:
              "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
          });
        });

        it("pushes nothing when none was asked for, or the rebase stopped", async () => {
          const bus = new CommandBus();
          registerRemoteHandlers(bus, db, refresher(), new WorktreeOperationQueue());
          const { pushTo: _pushTo, ...plain } = rebase;
          expect(await bus.dispatch("remote:rebaseOntoUpstream", plain)).toEqual({
            ok: true,
            value: { push: null }
          });

          vi.mocked(rebaseOntoUpstream).mockResolvedValueOnce(
            err({ kind: "remote", code: "rebase_conflict", message: "stopped" })
          );
          const stopped = await bus.dispatch("remote:rebaseOntoUpstream", rebase);
          expect(stopped.ok).toBe(false);
          expect(pushBranchWithLease).not.toHaveBeenCalled();
        });
      });
    });
  });

  it("inspects, tests, and explicitly applies an SSH remote recovery", async () => {
    const recovery: SshRemoteRecovery = {
      remote: "origin",
      httpsUrl: "https://github.com/pwrdrvr/PwrAgent.git",
      sshUrl: "git@github.com:pwrdrvr/PwrAgent.git",
      pushUrlWillAlsoChange: true
    };
    vi.mocked(inspectSshRemoteRecovery).mockResolvedValueOnce(ok(recovery));
    const db = {
      prepare: vi.fn(() => ({
        get: vi.fn(() => ({ path: "/repos/project", repoId: "repo-1" }))
      }))
    } as unknown as DB;
    const refresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn()
    } satisfies WorktreeRefresher;
    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    await expect(
      bus.dispatch("remote:inspectSshRecovery", {
        worktreeId: "worktree-1",
        operation: "pull"
      })
    ).resolves.toEqual(ok(recovery));
    await expect(
      bus.dispatch("remote:testSshRecovery", {
        worktreeId: "worktree-1",
        recovery
      })
    ).resolves.toEqual(ok(null));
    expect(testSshRemoteRecovery).toHaveBeenCalledWith(
      expect.any(Function),
      "/repos/project",
      recovery
    );
    expect(refresher.refreshRepoWorktrees).not.toHaveBeenCalled();

    await expect(
      bus.dispatch("remote:applySshRecovery", {
        worktreeId: "worktree-1",
        recovery
      })
    ).resolves.toEqual(ok(null));
    expect(applySshRemoteRecovery).toHaveBeenCalledWith(
      expect.any(Function),
      "/repos/project",
      recovery
    );
    expect(refresher.refreshRepoWorktrees).toHaveBeenCalledOnce();
    expect(refresher.refreshRepoWorktrees).toHaveBeenCalledWith("repo-1");
  });
});
